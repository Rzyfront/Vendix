import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';

import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CartPromotionsComponent } from '../cart-promotions/cart-promotions.component';
import {
  OrderLineItemComponent,
  cartItemToLineView,
} from '../order-line-item/order-line-item.component';
import {
  CurrencyPipe,
  CurrencyFormatService,
} from '../../../../../shared/pipes/currency';
import { Cart, CartItem, CartService } from '../../services/cart.service';
import { cartLineKey } from '../../utils/cart-line-key.util';
import { cartPayableTotal, cartTaxIncluded } from '../../utils/cart-tax.util';

/**
 * QUI-1227 (decisión 11A): la ÚNICA barra fija del carrito en la tienda en
 * línea. Reemplaza y une la antigua mini-barra del storefront y el pie fijo
 * de la página del carrito: no debe quedar otra barra de carrito abajo.
 *
 * Plegada: cantidad, total, «Ver detalle» y el botón «Pedir». Desplegada
 * (cajón que sube desde abajo, no un modal centrado): productos con cantidad
 * editable y quitar, subtotal, promociones, envío, impuestos incluidos (solo
 * si la tienda activa `show_tax_breakdown`) y total.
 *
 * Solo celular/tablet (`<1024px`); en escritorio manda la columna lateral
 * del carrito y del checkout. Las intenciones de compra salen por outputs;
 * editar cantidad o quitar usa `CartService` directamente, como la página
 * del carrito.
 *
 * El `CurrencyPipe` de Vendix es impuro y lee la moneda del tenant: por eso
 * `[attr.data-currency]` en los nodos raíz (re-render bajo OnPush).
 */
@Component({
  selector: 'app-cart-bar',
  standalone: true,
  imports: [
    IconComponent,
    ButtonComponent,
    CartPromotionsComponent,
    OrderLineItemComponent,
    CurrencyPipe,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="cart-bar" [attr.data-currency]="currencyCode()">
      <button
        type="button"
        class="cart-bar__summary"
        [attr.aria-label]="summaryAriaLabel()"
        [attr.aria-expanded]="detailOpen()"
        (click)="openDetail()"
      >
        <span class="cart-bar__badge" [class.cart-bar__badge--pulse]="pulse()">
          <app-icon name="shopping-bag" [size]="18" />
          <span class="cart-bar__count">{{
            itemCount() > 99 ? '99+' : itemCount()
          }}</span>
        </span>
        <span class="cart-bar__totals">
          <span class="cart-bar__total">{{ total() | currency }}</span>
          <span class="cart-bar__detail-link">
            Ver detalle
            <app-icon name="chevron-up" [size]="14" />
          </span>
        </span>
      </button>

      <button
        type="button"
        class="cart-bar__cta"
        (click)="onCheckout()"
        [disabled]="itemCount() === 0"
      >
        {{ checkoutLabel() }}
        <app-icon name="arrow-right" [size]="16" />
      </button>
    </div>

    @if (detailOpen()) {
      <div class="sheet-overlay" (click)="closeDetail()" aria-hidden="true"></div>
      <div
        class="sheet-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Detalle de tu pedido"
        [attr.data-currency]="currencyCode()"
      >
        <button
          type="button"
          class="sheet-handle"
          (click)="closeDetail()"
          aria-label="Cerrar detalle"
        ></button>

        <div class="sheet-header">
          <h3 class="sheet-title">
            Tu pedido
            <span class="sheet-count">({{ itemsLabel() }})</span>
          </h3>
          <button
            type="button"
            class="sheet-close"
            (click)="closeDetail()"
            aria-label="Cerrar"
          >
            <app-icon name="x" [size]="20" />
          </button>
        </div>

        <div class="sheet-body">
          <div class="sheet-lines">
            @for (line of lines(); track line.key) {
              <app-order-line-item
                [item]="line.view"
                mode="editable"
                [compact]="true"
                [updating]="updatingLineKey() === line.key"
                [maxQuantity]="maxQuantity()"
                (quantityChange)="updateQuantity(line.item, $event)"
                (remove)="removeItem(line.item)"
              />
            }
          </div>

          <div class="sheet-breakdown">
            <div class="sheet-row">
              <span class="sheet-label">Subtotal de productos</span>
              <span class="sheet-value">{{ (cart()?.subtotal ?? 0) | currency }}</span>
            </div>

            <app-cart-promotions [cart]="cart()" [showTier]="false" />

            <div class="sheet-row">
              <span class="sheet-label">Envío</span>
              <span class="sheet-value sheet-value--muted">Se calcula al pedir</span>
            </div>

            @if (showTaxes() && taxIncluded() > 0) {
              <div class="sheet-row" data-testid="cart-bar-taxes">
                <span class="sheet-label">Impuestos incluidos</span>
                <span class="sheet-value">{{ taxIncluded() | currency }}</span>
              </div>
            }

            <div class="sheet-divider"></div>

            <div class="sheet-row sheet-row--total">
              <span class="sheet-total-label">Total</span>
              <span class="sheet-total-value">{{ total() | currency }}</span>
            </div>
          </div>
        </div>

        <div class="sheet-footer">
          <button
            type="button"
            class="cart-bar__cta cart-bar__cta--full"
            (click)="closeDetail(); onCheckout()"
            [disabled]="itemCount() === 0"
          >
            {{ checkoutLabel() }}
            <app-icon name="arrow-right" [size]="16" />
          </button>

          @if (whatsappEnabled()) {
            <app-button
              variant="success"
              [fullWidth]="true"
              [disabled]="itemCount() === 0"
              customClasses="!bg-[#25D366] hover:!bg-[#1da851] !border-[#25D366] !text-white"
              (clicked)="closeDetail(); onWhatsapp()"
            >
              <app-icon slot="icon" name="message-circle" [size]="18" />
              Pedir por WhatsApp
            </app-button>
          }
        </div>
      </div>
    }
  `,
  styles: [
    `
      :host {
        display: block;
      }

      /* ---------- Barra plegada ---------- */
      .cart-bar {
        position: fixed;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: var(--z-fixed, 30);
        box-sizing: border-box;
        display: flex;
        align-items: center;
        gap: 12px;
        min-height: calc(64px + env(safe-area-inset-bottom, 0px));
        padding: 8px 12px calc(8px + env(safe-area-inset-bottom, 0px));
        background: var(--color-surface);
        border-top: 1px solid var(--color-border);
        box-shadow: 0 -4px 16px rgba(15, 23, 42, 0.08);
        animation: cart-bar-slide-up 0.26s ease-out;
      }

      .cart-bar__summary {
        flex: 1 1 auto;
        min-width: 0;
        min-height: 48px;
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--color-text-primary);
        font: inherit;
        text-align: left;
        cursor: pointer;
      }

      .cart-bar__summary:focus-visible,
      .cart-bar__cta:focus-visible {
        outline: 2px solid var(--color-ring, var(--color-primary));
        outline-offset: 2px;
      }

      .cart-bar__badge {
        position: relative;
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 40px;
        height: 40px;
        border-radius: var(--radius-md, 10px);
        background: var(--color-muted, var(--color-background));
        color: var(--color-text-primary);
      }

      .cart-bar__count {
        position: absolute;
        top: -6px;
        right: -6px;
        min-width: 18px;
        height: 18px;
        padding: 0 4px;
        box-sizing: border-box;
        border-radius: 9px;
        border: 2px solid var(--color-surface);
        background: var(--color-primary);
        color: var(--color-text-on-primary, #fff);
        font-size: 10px;
        font-weight: 700;
        line-height: 14px;
        text-align: center;
      }

      .cart-bar__badge--pulse {
        animation: cart-bar-pulse 0.4s ease-out;
      }

      .cart-bar__totals {
        display: flex;
        flex-direction: column;
        min-width: 0;
        gap: 2px;
      }

      .cart-bar__total {
        font-size: var(--fs-lg, 18px);
        font-weight: 800;
        line-height: 1.1;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .cart-bar__detail-link {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        font-size: var(--fs-xs, 12px);
        font-weight: 600;
        color: var(--color-primary);
      }

      .cart-bar__cta {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 48px;
        padding: 0 20px;
        border: 0;
        border-radius: var(--radius-lg, 12px);
        background: var(--color-primary);
        color: var(--color-text-on-primary, #fff);
        font: inherit;
        font-size: 15px;
        font-weight: 700;
        white-space: nowrap;
        cursor: pointer;
        box-shadow: 0 4px 12px rgba(var(--color-primary-rgb), 0.25);
        transition:
          filter 0.2s ease,
          transform 0.15s ease;
      }

      .cart-bar__cta:hover:not(:disabled) {
        filter: brightness(1.08);
      }

      .cart-bar__cta:active:not(:disabled) {
        transform: scale(0.97);
      }

      .cart-bar__cta:disabled {
        opacity: 0.4;
        cursor: not-allowed;
        box-shadow: none;
      }

      .cart-bar__cta--full {
        width: 100%;
      }

      /* ---------- Cajón del detalle ---------- */
      .sheet-overlay {
        position: fixed;
        inset: 0;
        z-index: 50;
        background: rgba(15, 23, 42, 0.5);
        animation: sheet-fade 0.2s ease;
      }

      .sheet-drawer {
        position: fixed;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: 51;
        display: flex;
        flex-direction: column;
        max-height: 88vh;
        background: var(--color-surface);
        border-radius: 20px 20px 0 0;
        box-shadow: 0 -12px 40px -12px rgba(15, 23, 42, 0.35);
        padding: 6px 16px calc(16px + env(safe-area-inset-bottom, 0px));
        animation: sheet-slide-up 0.28s cubic-bezier(0.22, 1, 0.36, 1);
      }

      .sheet-handle {
        width: 44px;
        height: 5px;
        padding: 0;
        border: none;
        border-radius: 999px;
        background: var(--color-border);
        margin: 6px auto 10px;
        cursor: pointer;
        flex-shrink: 0;
      }

      .sheet-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding-bottom: 12px;
        margin-bottom: 12px;
        border-bottom: 1px solid var(--color-border);
        flex-shrink: 0;
      }

      .sheet-title {
        margin: 0;
        font-size: 16px;
        font-weight: 700;
        color: var(--color-text-primary);
      }

      .sheet-count {
        font-size: 13px;
        font-weight: 500;
        color: var(--color-text-secondary);
      }

      .sheet-close {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 36px;
        height: 36px;
        border: none;
        border-radius: 50%;
        background: transparent;
        color: var(--color-text-secondary);
        cursor: pointer;
        flex-shrink: 0;
      }

      .sheet-close:hover {
        background: var(--color-muted);
        color: var(--color-text-primary);
      }

      .sheet-body {
        display: flex;
        flex-direction: column;
        gap: 16px;
        overflow-y: auto;
        flex: 1;
        min-height: 0;
      }

      .sheet-lines {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .sheet-breakdown {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 12px;
        border-radius: var(--radius-lg, 12px);
        background: var(--color-muted, var(--color-background));
      }

      .sheet-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }

      .sheet-label {
        font-size: 14px;
        color: var(--color-text-secondary);
      }

      .sheet-value {
        font-size: 14px;
        font-weight: 600;
        color: var(--color-text-primary);
        white-space: nowrap;
      }

      .sheet-value--muted {
        font-weight: 500;
        color: var(--color-text-secondary);
      }

      .sheet-divider {
        height: 1px;
        background: var(--color-border);
      }

      .sheet-total-label {
        font-size: 16px;
        font-weight: 700;
        color: var(--color-text-primary);
      }

      .sheet-total-value {
        font-size: 20px;
        font-weight: 800;
        color: var(--color-text-primary);
        white-space: nowrap;
      }

      .sheet-footer {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding-top: 12px;
        flex-shrink: 0;
      }

      @keyframes cart-bar-slide-up {
        from {
          transform: translateY(100%);
        }
        to {
          transform: translateY(0);
        }
      }

      @keyframes cart-bar-pulse {
        0% {
          transform: scale(1);
        }
        50% {
          transform: scale(1.15);
        }
        100% {
          transform: scale(1);
        }
      }

      @keyframes sheet-fade {
        from {
          opacity: 0;
        }
        to {
          opacity: 1;
        }
      }

      @keyframes sheet-slide-up {
        from {
          transform: translateY(100%);
        }
        to {
          transform: translateY(0);
        }
      }

      @media (min-width: 1024px) {
        :host {
          display: none;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .cart-bar,
        .cart-bar__badge--pulse,
        .sheet-overlay,
        .sheet-drawer {
          animation: none;
        }
      }
    `,
  ],
})
export class CartBarComponent {
  private readonly currencyFormat = inject(CurrencyFormatService);
  private readonly cartService = inject(CartService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** Carrito de origen; totales y líneas se leen reactivamente de aquí. */
  readonly cart = input<Cart | null>(null);
  /** Comprador con sesión (decide el rótulo del botón principal). */
  readonly isAuthenticated = input<boolean>(false);
  /** La tienda exige registro para comprar (junto con `!isAuthenticated`). */
  readonly requiresRegistration = input<boolean>(false);
  /** La tienda permite terminar el pedido por WhatsApp. */
  readonly whatsappEnabled = input<boolean>(false);
  /** Ajuste `ecommerce.checkout.show_tax_breakdown` (oculto por defecto). */
  readonly showTaxes = input<boolean>(false);
  /** Tope por producto de la tienda (`null` = sin tope). */
  readonly maxQuantity = input<number | null>(null);

  /** Botón principal («Pedir»). */
  readonly checkout = output<void>();
  /** Botón «Pedir por WhatsApp». */
  readonly whatsapp = output<void>();

  readonly detailOpen = signal(false);
  /** Línea con una edición en curso (por `line_key`). */
  readonly updatingLineKey = signal<string | null>(null);

  protected readonly currencyCode = this.currencyFormat.currencyCode;

  readonly total = computed<number>(() => cartPayableTotal(this.cart()));
  readonly taxIncluded = computed<number>(() => cartTaxIncluded(this.cart()));
  readonly itemCount = computed<number>(() => this.cart()?.item_count ?? 0);

  readonly itemsLabel = computed<string>(() => {
    const n = this.itemCount();
    return `${n} ${n === 1 ? 'producto' : 'productos'}`;
  });

  readonly summaryAriaLabel = computed<string>(
    () => `Ver detalle del pedido, ${this.itemsLabel()}`,
  );

  readonly checkoutLabel = computed<string>(() =>
    !this.isAuthenticated() && this.requiresRegistration()
      ? 'Iniciar sesión'
      : 'Pedir',
  );

  readonly lines = computed(() =>
    (this.cart()?.items ?? []).map((item) => ({
      item,
      key: this.lineKey(item),
      view: cartItemToLineView(item),
    })),
  );

  /** Pulso del contador cuando cambia la cantidad. */
  readonly pulse = signal(false);
  private pulseTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCount: number | null = null;

  constructor() {
    effect(() => {
      const count = this.itemCount();
      untracked(() => {
        if (this.lastCount !== null && this.lastCount !== count) {
          this.pulse.set(true);
          if (this.pulseTimer) clearTimeout(this.pulseTimer);
          this.pulseTimer = setTimeout(() => {
            this.pulse.set(false);
            this.pulseTimer = null;
          }, 400);
        }
        this.lastCount = count;
        // Al vaciar el carrito desde el detalle, el cajón se cierra solo.
        if (count === 0) this.detailOpen.set(false);
      });
    });

    this.destroyRef.onDestroy(() => {
      if (this.pulseTimer) clearTimeout(this.pulseTimer);
    });
  }

  openDetail(): void {
    if (this.itemCount() === 0) return;
    this.detailOpen.set(true);
  }

  closeDetail(): void {
    this.detailOpen.set(false);
  }

  onCheckout(): void {
    this.checkout.emit();
  }

  onWhatsapp(): void {
    this.whatsapp.emit();
  }

  /** Misma regla que la página del carrito: 0 quita, respeta el tope. */
  updateQuantity(item: CartItem, quantity: number): void {
    if (quantity <= 0) {
      this.removeItem(item);
      return;
    }
    if (quantity === item.quantity) return;
    const max = this.maxQuantity();
    if (max && quantity > max) {
      this.toast.warning(`Puedes agregar máximo ${max} unidades por producto.`);
      return;
    }
    const key = this.lineKey(item);
    this.updatingLineKey.set(key);
    const result = this.cartService.updateCartItem(
      {
        item_id: item.id,
        product_id: item.product_id,
        product_variant_id: item.product_variant_id || undefined,
        price_tier_id: item.price_tier?.id,
      },
      quantity,
    );
    if (!result) {
      this.updatingLineKey.set(null);
      return;
    }
    result.subscribe({
      next: () => this.updatingLineKey.set(null),
      error: () => {
        this.updatingLineKey.set(null);
        this.toast.error('No pudimos actualizar la cantidad.', 'Error al actualizar');
      },
    });
  }

  removeItem(item: CartItem): void {
    const result = this.cartService.removeCartItem({
      item_id: item.id,
      product_id: item.product_id,
      product_variant_id: item.product_variant_id || undefined,
      price_tier_id: item.price_tier?.id,
    });
    if (result) result.subscribe();
  }

  private lineKey(item: CartItem): string {
    return (
      item.line_key ??
      cartLineKey(item.product_id, item.product_variant_id, item.price_tier?.id)
    );
  }
}
