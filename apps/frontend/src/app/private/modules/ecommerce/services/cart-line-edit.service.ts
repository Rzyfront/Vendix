import { Injectable, inject } from '@angular/core';

import { ToastService } from '../../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../../../core/utils/api-error-handler';
import { CartItem, CartService } from './cart.service';

export interface CartQuantityOptions {
  /** Tope por producto de la tienda (`null` = sin tope). */
  maxQuantity: number | null;
  /** Avisa cuando la edición empieza (`true`) y termina (`false`). */
  onBusy?: (busy: boolean) => void;
}

/**
 * QUI-1227: una sola regla para editar líneas del carrito desde la barra
 * fija y desde la página del carrito. 0 quita la línea, el tope por producto
 * se respeta y un rechazo del servidor (p. ej. sin stock) muestra su mensaje,
 * que nombra el producto.
 */
@Injectable({ providedIn: 'root' })
export class CartLineEditService {
  private readonly cartService = inject(CartService);
  private readonly toast = inject(ToastService);

  changeQuantity(item: CartItem, quantity: number, options: CartQuantityOptions): void {
    if (quantity <= 0) {
      this.remove(item);
      return;
    }
    if (quantity === item.quantity) return;
    const max = options.maxQuantity;
    if (max && quantity > max) {
      this.toast.warning(`Puedes agregar máximo ${max} unidades por producto.`);
      return;
    }
    const result = this.cartService.updateCartItem(this.identify(item), quantity);
    if (!result) return;
    options.onBusy?.(true);
    result.subscribe({
      next: () => options.onBusy?.(false),
      error: (err: unknown) => {
        options.onBusy?.(false);
        this.toast.error(extractApiErrorMessage(err), 'Error al actualizar');
      },
    });
  }

  remove(item: CartItem): void {
    const result = this.cartService.removeCartItem(this.identify(item));
    result?.subscribe({
      error: (err: unknown) =>
        this.toast.error(extractApiErrorMessage(err), 'Error al quitar el producto'),
    });
  }

  private identify(item: CartItem) {
    return {
      item_id: item.id,
      product_id: item.product_id,
      product_variant_id: item.product_variant_id || undefined,
      price_tier_id: item.price_tier?.id,
      option_ids: item.options?.option_ids,
    };
  }
}
