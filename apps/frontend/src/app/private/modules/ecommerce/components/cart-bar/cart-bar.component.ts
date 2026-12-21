import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { CartPromotionsComponent } from '../cart-promotions/cart-promotions.component';
import {
  OrderLineItemComponent,
  cartItemToLineView,
} from '../order-line-item/order-line-item.component';
import { StoreBottomBarComponent } from '../store-bottom-bar/store-bottom-bar.component';
import { CurrencyPipe } from '../../../../../shared/pipes/currency';
import { Cart, CartItem } from '../../services/cart.service';
import { CartLineEditService } from '../../services/cart-line-edit.service';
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
 * del carrito y del checkout, salvo con `showOnDesktop` (detalle de producto). Las intenciones de compra salen por outputs;
 * editar cantidad o quitar usa `CartLineEditService`, igual que la página
 * del carrito.
 *
 * La barra, el cajón y sus estilos son de `app-store-bottom-bar`, que comparte
 * con el checkout.
 */
@Component({
  selector: 'app-cart-bar',
  standalone: true,
  imports: [
    IconComponent,
    ButtonComponent,
    CartPromotionsComponent,
    OrderLineItemComponent,
    StoreBottomBarComponent,
    CurrencyPipe,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-store-bottom-bar
      [itemCount]="itemCount()"
      [total]="total()"
      [ctaLabel]="checkoutLabel()"
      [ctaShortLabel]="ctaShortLabel()"
      [ctaDisabled]="itemCount() === 0"
      [showOnDesktop]="showOnDesktop()"
      [(detailOpen)]="detailOpen"
      [linesTemplate]="linesTpl"
      [breakdownTemplate]="breakdownTpl"
      [footerTemplate]="footerTpl"
      (cta)="onCheckout()"
    >
      <!-- Visible sin abrir el detalle: «Finalizar por WhatsApp» junto a
           «Pedir» (como el pie fijo del carrito antes de la barra única). -->
      @if (whatsappEnabled()) {
        <button
          barAction
          type="button"
          class="cart-bar__wa"
          data-testid="cart-bar-whatsapp"
          aria-label="Finalizar por WhatsApp"
          title="Finalizar por WhatsApp"
          [disabled]="itemCount() === 0"
          (click)="onWhatsapp()"
        >
          <app-icon name="message-circle" [size]="20" />
          <span class="cart-bar__wa-label">WhatsApp</span>
        </button>
      }
    </app-store-bottom-bar>

    <ng-template #linesTpl>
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
    </ng-template>

    <ng-template #breakdownTpl>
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
    </ng-template>

    <ng-template #footerTpl>
      @if (whatsappEnabled()) {
        <app-button
          variant="success"
          [fullWidth]="true"
          [disabled]="itemCount() === 0"
          customClasses="!bg-[var(--wa-green)] hover:!bg-[var(--wa-green-hover)] !border-[var(--wa-green)] !text-white"
          (clicked)="closeDetail(); onWhatsapp()"
        >
          <app-icon slot="icon" name="message-circle" [size]="18" />
          Finalizar por WhatsApp
        </app-button>
      }
    </ng-template>
  `,
  styles: [
    `
      /* Verde de marca de WhatsApp (tercero, no es token del tema). */
      :host {
        display: block;
        --wa-green: #25d366;
        --wa-green-hover: #1da851;
        --wa-green-shadow: rgba(37, 211, 102, 0.25);
        --wa-on-green: #fff;
      }

      /* WhatsApp en la barra plegada: cuadrado con el ícono en celular
         angosto (no le quita espacio al total ni a «Pedir»); con rótulo
         desde 480 px. */
      .cart-bar__wa {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-width: 48px;
        min-height: 48px;
        padding: 0 12px;
        border: 0;
        border-radius: var(--radius-lg, 12px);
        background: var(--wa-green);
        color: var(--wa-on-green);
        font: inherit;
        font-size: 15px;
        font-weight: 700;
        white-space: nowrap;
        cursor: pointer;
        box-shadow: 0 4px 12px var(--wa-green-shadow);
        transition:
          background-color 0.2s ease,
          transform 0.15s ease;
      }

      .cart-bar__wa:hover:not(:disabled) {
        background: var(--wa-green-hover);
      }

      .cart-bar__wa:active:not(:disabled) {
        transform: scale(0.97);
      }

      .cart-bar__wa:focus-visible {
        outline: 2px solid var(--color-ring, var(--color-primary));
        outline-offset: 2px;
      }

      .cart-bar__wa:disabled {
        opacity: 0.4;
        cursor: not-allowed;
        box-shadow: none;
      }

      .cart-bar__wa-label {
        display: none;
      }

      @media (min-width: 480px) {
        .cart-bar__wa-label {
          display: inline;
        }
      }

      @media (max-width: 379.98px) {
        .cart-bar__wa {
          min-width: 44px;
          padding: 0 10px;
        }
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
    `,
  ],
})
export class CartBarComponent {
  private readonly lineEdit = inject(CartLineEditService);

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
  /** También en escritorio (≥1024 px); hoy solo en el detalle de producto. */
  readonly showOnDesktop = input<boolean>(false);

  /** Botón principal («Pedir»). */
  readonly checkout = output<void>();
  /** Botón «Finalizar por WhatsApp» (barra y cajón). */
  readonly whatsapp = output<void>();

  readonly detailOpen = signal(false);
  /** Línea con una edición en curso (por `line_key`). */
  readonly updatingLineKey = signal<string | null>(null);

  readonly total = computed<number>(() => cartPayableTotal(this.cart()));
  readonly taxIncluded = computed<number>(() => cartTaxIncluded(this.cart()));
  readonly itemCount = computed<number>(() => this.cart()?.item_count ?? 0);

  /** Sin sesión en una tienda que exige cuenta: el botón abre el login. */
  private readonly needsLogin = computed<boolean>(
    () => !this.isAuthenticated() && this.requiresRegistration(),
  );

  readonly checkoutLabel = computed<string>(() =>
    this.needsLogin() ? 'Iniciar sesión' : 'Pedir',
  );

  /**
   * Bajo 480 px «Iniciar sesión» pasa a «Entrar» (`aria-label` conserva el
   * rótulo completo): con el botón de WhatsApp al lado, el total no se corta
   * en celulares de 360-390 px.
   */
  readonly ctaShortLabel = computed<string | null>(() =>
    this.needsLogin() ? 'Entrar' : null,
  );

  readonly lines = computed(() =>
    (this.cart()?.items ?? []).map((item) => ({
      item,
      key: this.lineKey(item),
      view: cartItemToLineView(item),
    })),
  );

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

  /** Misma regla que la página del carrito (`CartLineEditService`). */
  updateQuantity(item: CartItem, quantity: number): void {
    const key = this.lineKey(item);
    this.lineEdit.changeQuantity(item, quantity, {
      maxQuantity: this.maxQuantity(),
      onBusy: (busy) => this.updatingLineKey.set(busy ? key : null),
    });
  }

  removeItem(item: CartItem): void {
    this.lineEdit.remove(item);
  }

  private lineKey(item: CartItem): string {
    return (
      item.line_key ??
      cartLineKey(
        item.product_id,
        item.product_variant_id,
        item.price_tier?.id,
        item.options?.option_ids,
      )
    );
  }
}
