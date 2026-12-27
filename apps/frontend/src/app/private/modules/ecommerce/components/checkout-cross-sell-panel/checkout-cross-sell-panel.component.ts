import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  model,
  output,
} from '@angular/core';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import {
  CurrencyFormatService,
  CurrencyPipe,
} from '../../../../../shared/pipes/currency';
import { EcommerceProduct } from '../../services/catalog.service';
import { crossSellNeedsSelector } from '../../../../../shared/utils/checkout-cross-sell.util';
import { AppImageDirective } from '../../../../../shared/directives/app-image.directive';
import { IMAGE_DISPLAY } from '../../../../../shared/utils/image-sizes.util';

/**
 * Paso «¿Se te olvidó algo?» antes de pagar (QUI-1138).
 *
 * Solo pinta: el checkout decide qué productos sugerir y hace la adición.
 * «Volver» y la X dejan al cliente en el paso donde estaba; «Ir a pagar»
 * emite `continue`.
 *
 * Los colores salen del tema de la tienda (`--color-primary` y compañía) y
 * las animaciones se apagan con «reducir movimiento».
 */
@Component({
  selector: 'app-checkout-cross-sell-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AppImageDirective, ModalComponent, IconComponent, CurrencyPipe],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [size]="products().length > 3 ? 'lg' : 'md'"
      [title]="title()"
      subtitle="Súmalo con un toque"
    >
      <span slot="header" class="cs-mark" aria-hidden="true">
        <app-icon name="shopping-bag" [size]="20" />
        <app-icon class="cs-mark__spark" name="sparkles" [size]="12" />
      </span>

      <p class="cs-cheer" role="status" [class.cs-cheer--on]="addedCount() > 0">
        @if (addedCount() > 0) {
          <app-icon name="heart" [size]="16" class="cs-cheer__heart" />
          <span>
            ¡Buena elección!
            {{
              addedCount() === 1
                ? 'Ya va en tu pedido.'
                : 'Ya van ' + addedCount() + ' en tu pedido.'
            }}
          </span>
        }
      </p>

      <ul
        class="cs-grid"
        [class.cs-grid--one]="products().length === 1"
        [class.cs-grid--two]="products().length === 2"
        [attr.data-currency]="currencyCode()"
      >
        @for (product of products(); track product.id; let i = $index) {
          @let added = addedIds().includes(product.id);
          @let adding = addingId() === product.id;
          @let off = discount(product);
          <li
            class="cs-card"
            [class.cs-card--added]="added"
            [style.--cs-delay]="(i < 8 ? i : 8) * 50 + 'ms'"
          >
            <div class="cs-media" [attr.data-tint]="i % 4">
              @if (product.image_url) {
                <img
                  [appImage]="product.image_url"
                  [imageSizes]="product.image_url_sizes"
                  [display]="cardDisplay"
                  [coverRatio]="5 / 4"
                  [alt]="product.name"
                  class="cs-media__img"
                />
              } @else {
                <span class="cs-media__empty" aria-hidden="true">
                  <app-icon name="shopping-bag" [size]="30" />
                </span>
              }
              @if (off > 0) {
                <span class="cs-off">-{{ off }}%</span>
              }
              @if (added) {
                <span class="cs-check" aria-hidden="true">
                  <app-icon name="check" [size]="16" />
                </span>
                <app-icon
                  name="heart"
                  [size]="26"
                  class="cs-heart"
                  aria-hidden="true"
                />
              }
            </div>

            <div class="cs-info">
              <p class="cs-name" [title]="product.name">{{ product.name }}</p>
              <p class="cs-price">
                <span class="cs-price__now">{{
                  price(product) | currency
                }}</span>
                @if (product.price_unit?.label; as unit) {
                  <span class="cs-price__unit">{{ unit }}</span>
                }
                @if (off > 0) {
                  <s class="cs-price__before">{{
                    priceBefore(product) | currency
                  }}</s>
                }
              </p>
              <button
                type="button"
                class="cs-add"
                [class.cs-add--added]="added"
                [disabled]="added || adding"
                [attr.aria-busy]="adding"
                [attr.aria-label]="
                  (added
                    ? 'Agregado: '
                    : needsSelector(product)
                      ? 'Elegir opción de '
                      : 'Agregar ') + product.name
                "
                (click)="add.emit(product)"
              >
                <app-icon
                  [name]="
                    adding
                      ? 'loader-2'
                      : added
                        ? 'check'
                        : needsSelector(product)
                          ? 'eye'
                          : 'plus'
                  "
                  [size]="16"
                  [spin]="adding"
                />
                {{ added ? 'Agregado' : needsSelector(product) ? 'Elegir' : 'Agregar' }}
              </button>
            </div>
          </li>
        }
      </ul>

      <div slot="footer" class="cs-foot" [attr.data-currency]="currencyCode()">
        <p class="cs-total">
          <span class="cs-total__label">Subtotal</span>
          <!-- Se vuelve a crear al cambiar el valor: así late al agregar. -->
          @for (amount of [subtotal()]; track amount) {
            <span class="cs-total__value">{{ amount | currency }}</span>
          }
        </p>
        <button
          type="button"
          class="cs-btn cs-btn--ghost"
          (click)="isOpen.set(false)"
        >
          Volver
        </button>
        <button
          type="button"
          class="cs-btn cs-btn--pay"
          [disabled]="continuing()"
          [attr.aria-busy]="continuing()"
          (click)="continue.emit()"
        >
          @if (continuing()) {
            <app-icon name="loader-2" [size]="18" [spin]="true" />
            <span class="sr-only">Calculando tu envío</span>
          } @else {
            Ir a pagar
            <app-icon class="cs-btn__arrow" name="arrow-right" [size]="16" />
          }
        </button>
      </div>
    </app-modal>
  `,
  styles: [
    `
      :host {
        /* Todo sale de la paleta de la tienda (primario, secundario y acento). */
        --cs-on-primary: var(--dark-on-primary, var(--color-text-on-primary, #fff));
        --cs-on-secondary: var(--color-text-on-secondary, #fff);
        --cs-heart: color-mix(in srgb, var(--color-primary) 80%, var(--color-text-primary));
        --cs-ink: var(--color-text-primary);
        --cs-soft: color-mix(in srgb, var(--color-text-primary) 68%, transparent);
        --cs-ease: cubic-bezier(0.34, 1.56, 0.64, 1);
      }

      /* ---------- Cabecera ---------- */
      .cs-mark {
        position: relative;
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 40px;
        height: 40px;
        border-radius: 14px;
        background: linear-gradient(
          135deg,
          var(--color-primary),
          color-mix(in srgb, var(--color-primary) 62%, var(--color-accent))
        );
        color: var(--cs-on-primary);
        box-shadow: 0 6px 14px
          color-mix(in srgb, var(--color-primary) 32%, transparent);
      }

      .cs-mark__spark {
        position: absolute;
        top: 3px;
        right: 3px;
        color: currentColor;
        animation: cs-twinkle 2.4s ease-in-out infinite;
      }

      /* ---------- Mensaje al agregar ---------- */
      .cs-cheer {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        margin: 0;
        font-size: 14px;
        font-weight: 600;
        color: var(--cs-ink);
      }

      .cs-cheer--on {
        margin-bottom: 12px;
        padding: 8px 14px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--color-primary) 12%, var(--color-surface));
        animation: cs-pop 0.35s var(--cs-ease);
      }

      .cs-cheer__heart,
      .cs-heart {
        color: var(--cs-heart);
      }

      /* Letra clara u oscura según la luminosidad del color de la tienda: por encima de 0.66 el blanco baja de 3.5:1. */
      @supports (color: oklch(from red clamp(0.2, (0.66 - l) * 1000, 1) 0 0)) {
        :host {
          --cs-on-primary: var(--dark-on-primary, oklch(from var(--color-primary) clamp(0.2, (0.66 - l) * 1000, 1) 0 0));
          --cs-on-secondary: oklch(from var(--color-secondary) clamp(0.2, (0.66 - l) * 1000, 1) 0 0);
        }
      }

      /* ---------- Productos ---------- */
      .cs-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 12px;
        margin: 0;
        padding: 2px;
        list-style: none;
      }

      .cs-grid--one {
        grid-template-columns: minmax(0, 260px);
        justify-content: center;
      }

      .cs-card {
        position: relative;
        display: flex;
        flex-direction: column;
        min-width: 0;
        overflow: hidden;
        border: 1.5px solid var(--color-border);
        border-radius: 20px;
        background: var(--color-surface);
        box-shadow: 0 2px 10px rgba(15, 23, 42, 0.05);
        transition:
          transform 0.25s ease,
          box-shadow 0.25s ease,
          border-color 0.25s ease;
        animation: cs-rise 0.4s ease-out both;
        animation-delay: var(--cs-delay, 0ms);
      }

      .cs-card--added {
        border-color: var(--color-primary);
        box-shadow: 0 8px 22px
          color-mix(in srgb, var(--color-primary) 20%, transparent);
      }

      .cs-media {
        --cs-tint: var(--color-primary);
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        aspect-ratio: 5 / 4;
        overflow: hidden;
        background:
          radial-gradient(
            circle at 82% 14%,
            color-mix(in srgb, var(--cs-tint) 26%, transparent) 0 14%,
            transparent 15%
          ),
          radial-gradient(
            circle at 10% 92%,
            color-mix(in srgb, var(--cs-tint) 20%, transparent) 0 20%,
            transparent 21%
          ),
          color-mix(in srgb, var(--cs-tint) 13%, var(--color-surface));
      }

      .cs-media[data-tint='1'] {
        --cs-tint: color-mix(in srgb, var(--color-secondary) 60%, var(--color-primary));
      }

      .cs-media[data-tint='2'] {
        --cs-tint: color-mix(in srgb, var(--color-accent) 70%, var(--color-primary));
      }

      .cs-media[data-tint='3'] {
        --cs-tint: color-mix(in srgb, var(--color-primary) 55%, var(--color-secondary));
      }

      .cs-media__img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        transition: transform 0.4s ease;
      }

      .cs-media__empty {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 68px;
        height: 68px;
        border-radius: 50%;
        background: var(--color-surface);
        color: color-mix(in srgb, var(--cs-tint) 80%, var(--color-text-primary));
        box-shadow: 0 8px 18px
          color-mix(in srgb, var(--cs-tint) 28%, transparent);
        transition: transform 0.3s var(--cs-ease);
      }

      .cs-off {
        position: absolute;
        top: 10px;
        left: 10px;
        padding: 3px 9px;
        border-radius: 999px;
        background: var(--color-secondary);
        color: var(--cs-on-secondary);
        font-size: 12px;
        font-weight: 700;
        line-height: 1.3;
      }

      .cs-check {
        position: absolute;
        top: 10px;
        right: 10px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border-radius: 50%;
        background: var(--color-primary);
        color: var(--cs-on-primary);
        box-shadow: 0 0 0 3px var(--color-surface);
        animation: cs-pop 0.4s var(--cs-ease);
      }

      .cs-heart {
        position: absolute;
        left: calc(50% - 13px);
        bottom: 8px;
        opacity: 0;
        pointer-events: none;
        animation: cs-float 0.9s ease-out;
      }

      .cs-info {
        display: flex;
        flex: 1 1 auto;
        flex-direction: column;
        gap: 6px;
        padding: 12px;
      }

      .cs-name {
        display: -webkit-box;
        margin: 0;
        overflow: hidden;
        color: var(--cs-ink);
        font-size: 14px;
        font-weight: 600;
        line-height: 1.3;
        overflow-wrap: anywhere;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
      }

      .cs-price {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 2px 6px;
        margin: auto 0 2px;
      }

      .cs-price__now {
        color: var(--cs-ink);
        font-size: 18px;
        font-weight: 800;
        letter-spacing: -0.01em;
        font-variant-numeric: tabular-nums;
      }

      .cs-price__unit,
      .cs-price__before {
        color: var(--cs-soft);
        font-size: 12px;
      }

      .cs-add {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        width: 100%;
        min-height: 44px;
        padding: 0 12px;
        border: 1.5px solid transparent;
        border-radius: 999px;
        background: var(--color-primary);
        color: var(--cs-on-primary);
        font: inherit;
        font-size: 14px;
        font-weight: 700;
        cursor: pointer;
        box-shadow: 0 6px 14px
          color-mix(in srgb, var(--color-primary) 28%, transparent);
        transition:
          transform 0.15s ease,
          filter 0.2s ease;
      }

      .cs-add:active:not(:disabled),
      .cs-btn:active:not(:disabled) {
        transform: scale(0.97);
      }

      .cs-add:disabled {
        cursor: default;
      }

      .cs-add--added {
        border-color: color-mix(in srgb, var(--color-primary) 45%, transparent);
        background: color-mix(in srgb, var(--color-primary) 12%, var(--color-surface));
        color: var(--cs-ink);
        box-shadow: none;
      }

      /* ---------- Pie: resumen y dos botones iguales en una línea ---------- */
      .cs-foot {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) minmax(0, 1fr);
        align-items: center;
        gap: 8px;
        width: 100%;
      }

      .cs-total {
        display: flex;
        flex-direction: column;
        min-width: 0;
        margin: 0;
        padding-right: 4px;
        line-height: 1.2;
        white-space: nowrap;
      }

      .cs-total__label {
        color: var(--cs-soft);
        font-size: 12px;
      }

      .cs-total__value {
        display: inline-block;
        color: var(--cs-ink);
        font-size: 15px;
        font-weight: 800;
        font-variant-numeric: tabular-nums;
        transform-origin: left center;
        animation: cs-beat 0.4s ease-out;
      }

      .cs-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-width: 0;
        min-height: 48px;
        padding: 0 8px;
        border: 1.5px solid transparent;
        border-radius: 999px;
        font: inherit;
        font-size: 14px;
        font-weight: 700;
        white-space: nowrap;
        cursor: pointer;
        transition:
          transform 0.15s ease,
          filter 0.2s ease,
          background 0.2s ease;
      }

      .cs-btn--ghost {
        border-color: var(--color-border);
        background: var(--color-surface);
        color: var(--cs-ink);
      }

      .cs-btn--pay {
        background: var(--color-primary);
        color: var(--cs-on-primary);
        box-shadow: 0 8px 18px
          color-mix(in srgb, var(--color-primary) 32%, transparent);
      }

      .cs-btn--pay:disabled {
        cursor: progress;
      }

      .cs-btn__arrow {
        transition: transform 0.2s ease;
      }

      .cs-add:focus-visible,
      .cs-btn:focus-visible {
        outline: 3px solid var(--cs-ink);
        outline-offset: 2px;
      }

      @media (max-width: 359px) {
        .cs-btn {
          padding: 0 4px;
          font-size: 13px;
        }

        .cs-btn__arrow {
          display: none;
        }
      }

      @media (min-width: 640px) {
        .cs-grid {
          grid-template-columns: repeat(3, minmax(0, 1fr));
          gap: 16px;
        }

        .cs-grid--two {
          grid-template-columns: repeat(2, minmax(0, 240px));
          justify-content: center;
        }

        .cs-grid--one {
          grid-template-columns: minmax(0, 280px);
        }

        .cs-foot {
          grid-template-columns: minmax(0, 1fr) 168px 168px;
          gap: 12px;
        }

        .cs-total__value {
          font-size: 20px;
        }

        .cs-btn {
          font-size: 15px;
        }
      }

      @media (min-width: 960px) {
        .cs-grid:not(.cs-grid--one, .cs-grid--two) {
          grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
        }
      }

      @media (hover: hover) {
        .cs-card:hover {
          transform: translateY(-4px);
          border-color: color-mix(in srgb, var(--color-primary) 45%, var(--color-border));
          box-shadow: 0 14px 28px rgba(15, 23, 42, 0.1);
        }

        .cs-card:hover .cs-media__img {
          transform: scale(1.05);
        }

        .cs-card:hover .cs-media__empty {
          transform: scale(1.08) rotate(-6deg);
        }

        .cs-add:hover:not(:disabled),
        .cs-btn--pay:hover:not(:disabled) {
          filter: brightness(1.06);
        }

        .cs-btn--ghost:hover {
          background: color-mix(in srgb, var(--color-primary) 8%, var(--color-surface));
        }

        .cs-btn--pay:hover .cs-btn__arrow {
          transform: translateX(3px);
        }
      }

      @keyframes cs-rise {
        from {
          opacity: 0;
          transform: translateY(14px);
        }
      }

      @keyframes cs-pop {
        from {
          opacity: 0;
          transform: scale(0.7);
        }
      }

      @keyframes cs-beat {
        40% {
          transform: scale(1.1);
        }
      }

      @keyframes cs-float {
        15% {
          opacity: 1;
        }

        to {
          opacity: 0;
          transform: translateY(-70px) scale(1.5);
        }
      }

      @keyframes cs-twinkle {
        50% {
          opacity: 0.45;
          transform: scale(0.8) rotate(18deg);
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .cs-card,
        .cs-cheer--on,
        .cs-check,
        .cs-heart,
        .cs-mark__spark,
        .cs-total__value {
          animation: none;
        }

        .cs-card,
        .cs-add,
        .cs-btn,
        .cs-btn__arrow,
        .cs-media__img,
        .cs-media__empty {
          transition: none;
        }
      }
    `,
  ],
})
export class CheckoutCrossSellPanelComponent {
  protected readonly cardDisplay = IMAGE_DISPLAY.card;
  private readonly currencyService = inject(CurrencyFormatService);
  /** El `CurrencyPipe` de Vendix es impuro: el atributo fuerza su repintado. */
  protected readonly currencyCode = this.currencyService.currencyCode;

  readonly isOpen = model<boolean>(false);
  readonly title = input<string>('');
  readonly products = input<EcommerceProduct[]>([]);
  /** Productos que el cliente ya agregó desde este paso. */
  readonly addedIds = input<number[]>([]);
  readonly addingId = input<number | null>(null);
  readonly subtotal = input<number>(0);
  /** Recotizando el envío antes de pasar al pago. */
  readonly continuing = input<boolean>(false);

  readonly add = output<EcommerceProduct>();
  readonly continue = output<void>();

  /** Sugerencias de este paso que ya van en el pedido. */
  protected readonly addedCount = computed(() => {
    const ids = new Set(this.addedIds());
    return this.products().filter((product) => ids.has(product.id)).length;
  });

  protected needsSelector(product: EcommerceProduct): boolean {
    return crossSellNeedsSelector(product);
  }

  /** Promoción que el pedido ya puede aplicar: si pide compra mínima, debe estar cumplida. */
  private promotion(product: EcommerceProduct) {
    const promo = product.active_promotion;
    return promo && this.subtotal() >= Number(promo.min_purchase_amount ?? 0) ? promo : null;
  }

  /** Precio que cobra el carrito: con la promoción activa, si la hay. */
  protected price(product: EcommerceProduct): number {
    const promo = Number(this.promotion(product)?.promotional_price);
    return promo > 0 ? promo : Number(product.final_price) || 0;
  }

  protected priceBefore(product: EcommerceProduct): number {
    return Number(this.promotion(product) ? product.final_price : product.regular_final_price) || 0;
  }

  /** Porcentaje de rebaja real (0 = sin rebaja), con los precios del servidor. */
  protected discount(product: EcommerceProduct): number {
    const now = this.price(product);
    const before = this.priceBefore(product);
    return before > now && now > 0 ? Math.round((1 - now / before) * 100) : 0;
  }
}
