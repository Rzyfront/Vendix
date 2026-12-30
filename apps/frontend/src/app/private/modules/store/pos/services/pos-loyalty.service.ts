import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import type {
  LoyaltyReward,
  LoyaltySaleCustomer,
  LoyaltySaleLine,
  PreparedLoyaltyReward,
} from '../../loyalty-counter/loyalty-counter.model';
import { LoyaltyCounterService } from '../../loyalty-counter/loyalty-counter.service';
import { hasRewardProduct, isLoyaltyRewardCode } from '../../loyalty-counter/loyalty-counter.util';
import { cartGrossTotal, cartLineGross } from '../utils/pos-discount-tax.util';
import { PosCartService } from './pos-cart.service';

type AddProduct = (product_id: number, variant_id: number | null) => Promise<void>;

interface WaitingReward extends PreparedLoyaltyReward {
  customer_id: number;
  name: string;
}

/** QUI-1492 — la venta de la caja vista desde la tarjeta de fidelidad. */
@Injectable({ providedIn: 'root' })
export class PosLoyaltyService {
  private readonly cart = inject(PosCartService);
  private readonly counter = inject(LoyaltyCounterService);
  private readonly toast = inject(ToastService);

  /** La pantalla de la caja sabe agregar: abre variantes, opciones o báscula si hace falta. */
  addProduct: AddProduct | null = null;

  readonly customer = computed<LoyaltySaleCustomer | null>(() => {
    const customer = this.cart.cartState()?.customer;
    return customer?.id
      ? {
          id: Number(customer.id),
          name:
            customer.legal_name ||
            [customer.first_name, customer.last_name].filter(Boolean).join(' ') ||
            customer.name ||
            '',
          phone: customer.phone,
        }
      : null;
  });
  readonly lines = computed<LoyaltySaleLine[]>(() =>
    (this.cart.cartState()?.items ?? []).map((item) => ({
      ...(item.itemType === 'custom'
        ? {}
        : { product_id: Number(item.product.id), variant_id: item.variant_id ?? undefined }),
      quantity: Math.max(1, Math.round(item.quantity)),
      total: Math.max(0, Math.round(cartLineGross(item) * 100) / 100),
    })),
  );
  readonly discounts = computed(() => {
    const state = this.cart.cartState();
    return state?.items?.length ? cartGrossTotal(state.items) - state.summary.total : 0;
  });
  readonly orderId = computed(() => this.cart.cartState()?.linkedOrderId ?? null);
  readonly appliedCode = computed(() => this.cart.cartState()?.appliedCoupon?.code ?? null);

  /** El premio elegido mientras su producto entra a la venta. */
  private readonly waiting = signal<WaitingReward | null>(null);
  private readonly working = signal(false);
  readonly busy = computed(() => this.working() || this.cart.couponChecking());
  readonly note = computed(() => {
    const waiting = this.waiting();
    return waiting && !this.working() ? `Agrega «${waiting.name}» a la venta para aplicar el premio.` : '';
  });

  constructor() {
    effect(() => {
      const waiting = this.waiting();
      if (!waiting || this.working()) return;
      const same_customer = this.customer()?.id === waiting.customer_id;
      if (same_customer && !hasRewardProduct(this.lines(), waiting)) return;
      untracked(() => {
        this.waiting.set(null);
        if (same_customer) void this.apply(waiting.coupon_code);
      });
    });
  }

  /** Deja el premio puesto antes de cobrar; si falta su producto, lo agrega. */
  async use(reward: LoyaltyReward): Promise<void> {
    const customer = this.customer();
    if (!customer || this.working()) return;
    this.working.set(true);
    this.waiting.set(null);
    try {
      const prepared = await firstValueFrom(this.counter.prepare(reward.id, customer.id));
      if (this.customer()?.id !== customer.id) return;
      this.waiting.set({ ...prepared, customer_id: customer.id, name: reward.product_name ?? 'el producto' });
      if (!hasRewardProduct(this.lines(), prepared) && prepared.product_id != null) {
        await this.addProduct?.(prepared.product_id, prepared.variant_id);
      }
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      // Al soltarlo, el efecto pone el código apenas el producto esté en la venta.
      this.working.set(false);
    }
  }

  /** El premio vuelve a la tarjeta; el producto queda en la venta a su precio. */
  remove(): void {
    if (!isLoyaltyRewardCode(this.appliedCode())) return;
    this.cart.removeCoupon().subscribe(() => this.toast.info('El premio volvió a la tarjeta del cliente.'));
  }

  private async apply(code: string): Promise<void> {
    this.working.set(true);
    try {
      await firstValueFrom(this.cart.applyCode(code));
      this.toast.success('Premio aplicado');
    } catch (error) {
      this.toast.error(error instanceof Error ? error.message : 'No se pudo aplicar el premio.');
    } finally {
      this.working.set(false);
    }
  }
}
