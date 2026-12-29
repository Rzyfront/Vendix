import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { PAYMENT_CONFIRMED_EVENT, type PaymentConfirmedEvent } from '../contracts/payment-events.contract';
import { OrderAutoFinishService } from './order-auto-finish.service';

/** Quien entrega todavía termina sus propios pasos (factura, ruta, avisos). */
export const DELIVERY_SETTLES_MS = 3_000;

/**
 * QUI-1489 — adelanta la finalización sin esperar la revisión de cada minuto. Si algo se
 * pierde aquí, `ValidatedOrderFinishJob` la encuentra anotada.
 */
@Injectable()
export class OrderAutoFinishListener {
  private readonly logger = new Logger(OrderAutoFinishListener.name);

  constructor(
    private readonly autoFinish: OrderAutoFinishService,
    private readonly stores: StoreContextRunner,
  ) {}

  @OnEvent(PAYMENT_CONFIRMED_EVENT)
  async onPaymentConfirmed(event: PaymentConfirmedEvent): Promise<void> {
    await this.run(event.store_id, () => this.autoFinish.attemptByPayment(event.store_id, event.payment_ref));
  }

  @OnEvent('order.status_changed')
  onStatusChanged(event: { store_id?: number; order_id?: number; new_state?: string }): void {
    const { store_id, order_id, new_state } = event ?? {};
    if (new_state !== 'delivered' || !store_id || !order_id) return;
    setTimeout(
      () => void this.run(store_id, () => this.autoFinish.attemptByOrder(store_id, order_id)),
      DELIVERY_SETTLES_MS,
    ).unref?.();
  }

  private async run(storeId: number, attempt: () => Promise<unknown>): Promise<void> {
    try {
      await this.stores.runInStoreContext(storeId, attempt);
    } catch (error) {
      this.logger.error(`[auto-finish] store=${storeId}: ${(error as Error)?.message}`);
    }
  }
}
