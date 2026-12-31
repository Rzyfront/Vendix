import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable } from 'rxjs';

import { DialogService, ToastService } from '../../../../../../shared/components/index';
import { formatStockWarningSummary } from '../../../../../../core/utils/stock-shortage.util';
import type { ProductionOrder } from '../../../restaurant-ops/production/interfaces';
import { ProductionOrdersService } from '../../../restaurant-ops/production/services/production-orders.service';
import { formatYieldQuantity } from '../../../restaurant-ops/production/services/yield-unit.util';
import type { ProductionListOrder } from '../../interfaces';
import { formatQuantity } from '../utils/orders-list.util';

/**
 * Start, complete and cancel a kitchen order from its row (they used to live in
 * the list of Producción de restaurante). Provided by the page, so it dies with it.
 */
@Injectable()
export class KitchenOrderActions {
  private readonly orders = inject(ProductionOrdersService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);

  /** Order whose transition is in flight. */
  readonly processingId = signal<number | null>(null);

  async start(order: ProductionListOrder, done: () => void): Promise<void> {
    if (this.processingId() != null) return;
    const ok = await this.dialog.confirm({
      title: 'Iniciar producción',
      message: '¿Iniciar esta orden de producción?',
      confirmText: 'Iniciar',
      cancelText: 'Cancelar',
    });
    if (!ok) return;
    this.run(order, this.orders.start(order.id), 'Error al iniciar la producción', () => {
      this.toast.success('Producción iniciada');
      done();
    });
  }

  async complete(order: ProductionListOrder, done: () => void): Promise<void> {
    if (this.processingId() != null) return;
    const produced = await this.askProduced(order);
    if (produced == null) return;
    this.run(
      order,
      this.orders.complete(order.id, { produced_qty: produced }),
      'Error al completar la producción',
      (completed) => {
        this.toast.success('Producción completada: stock generado y consumos registrados');
        if (completed?.stock_warnings?.length) {
          this.toast.warning(formatStockWarningSummary(completed.stock_warnings));
        }
        done();
      },
    );
  }

  async cancel(order: ProductionListOrder, done: () => void): Promise<void> {
    if (this.processingId() != null) return;
    const ok = await this.dialog.confirm({
      title: 'Cancelar producción',
      message: `¿Cancelar la producción de "${this.name(order)}"? Esta acción no se puede deshacer.`,
      confirmText: 'Cancelar producción',
      cancelText: 'Volver',
      confirmVariant: 'danger',
    });
    if (!ok) return;
    this.run(order, this.orders.cancel(order.id), 'Error al cancelar la producción', () => {
      this.toast.success('Producción cancelada');
      done();
    });
  }

  /** Quantity to register, or null when the person backs out. */
  private async askProduced(order: ProductionListOrder): Promise<number | null> {
    const title = `Completar producción de ${this.name(order)}`;
    if (order.source === 'order') {
      // Linked to a sale (T13): the quantity is the purchased one, no batch rounding.
      const sale = order.sale_order?.order_number;
      const ok = await this.dialog.confirm({
        title,
        message: `Se registrará lo producido (${formatQuantity(order.planned_qty)}) y quedará reservado para el pedido${sale ? ' ' + sale : ''}.`,
        confirmText: 'Completar',
        cancelText: 'Cancelar',
      });
      return ok ? Number(order.planned_qty) : null;
    }
    // Production always runs whole recipe batches (QUI-965): the user types how
    // many times the recipe was made; produced units = batches × yield.
    const rawYield = Number(order.recipe?.yield_quantity);
    const yieldQty = Number.isFinite(rawYield) && rawYield > 0 ? rawYield : 1;
    const unit = order.recipe?.yield_unit ?? 'unidades';
    const planned = Math.max(1, Math.round(Number(order.planned_qty) / yieldQty));
    const value = await this.dialog.prompt({
      title,
      message: `Indica cuántas tandas de la receta se hicieron (cada tanda rinde ${formatYieldQuantity(yieldQty, unit, formatQuantity(yieldQty))}; planeado: ${formatYieldQuantity(order.planned_qty, unit, formatQuantity(order.planned_qty))}). Al confirmar, se descuentan los insumos de la receta multiplicados por las tandas y se suma el stock del producto terminado.`,
      placeholder: 'Número de tandas',
      defaultValue: String(planned),
      confirmText: 'Completar y registrar stock',
      cancelText: 'Cancelar',
      inputType: 'number',
    });
    if (value == null) return null;
    const batches = Number(value);
    if (!Number.isInteger(batches) || batches < 1) {
      this.toast.error('Las tandas deben ser un número entero mayor o igual a 1');
      return null;
    }
    return batches * yieldQty;
  }

  private run(
    order: ProductionListOrder,
    request: Observable<ProductionOrder>,
    fallback: string,
    onDone: (result: ProductionOrder) => void,
  ): void {
    this.processingId.set(order.id);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (result) => {
        this.processingId.set(null);
        onDone(result);
      },
      error: (error: unknown) => {
        this.processingId.set(null);
        this.toast.error(typeof error === 'string' ? error : fallback);
      },
    });
  }

  private name(order: ProductionListOrder): string {
    return order.product?.name ?? `#${order.id}`;
  }
}
