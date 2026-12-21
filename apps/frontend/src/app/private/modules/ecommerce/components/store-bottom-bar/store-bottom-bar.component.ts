import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  TemplateRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';

import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import {
  CurrencyPipe,
  CurrencyFormatService,
} from '../../../../../shared/pipes/currency';
import { BottomBarClearanceDirective } from './bottom-bar-clearance.directive';

/**
 * Chasis de la barra fija inferior de la tienda en línea (`<1024px`): cantidad,
 * total, «Ver detalle» con su cajón y el botón principal. Lo usan la barra del
 * carrito (`app-cart-bar`) y la del checkout; cada una aporta sus cifras, sus
 * acciones y el contenido del cajón por plantillas (se crean solo al abrirlo).
 *
 * El `CurrencyPipe` de Vendix es impuro y lee la moneda del tenant: por eso
 * `[attr.data-currency]` en los nodos raíz (re-render bajo OnPush).
 */
@Component({
  selector: 'app-store-bottom-bar',
  standalone: true,
  imports: [
    IconComponent,
    CurrencyPipe,
    NgTemplateOutlet,
    BottomBarClearanceDirective,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'closeDetail()',
    '[class.store-bottom-bar--desktop]': 'showOnDesktop()',
  },
  template: `
    <div
      class="cart-bar"
      [class.cart-bar--nav]="backLabel()"
      [attr.data-currency]="currencyCode()"
      appBottomBarClearance
    >
      <ng-content select="[barAlert]" />

      @if (backLabel(); as label) {
        <button
          type="button"
          class="cart-bar__back"
          [attr.aria-label]="label"
          [title]="label"
          (click)="back.emit()"
        >
          <app-icon name="arrow-left" [size]="18" />
        </button>
      }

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

      <!-- Acción secundaria opcional junto al botón principal (p. ej.
           «Finalizar por WhatsApp» en la barra del carrito). -->
      <ng-content select="[barAction]" />

      <button
        type="button"
        class="cart-bar__cta"
        [attr.aria-label]="ctaShortLabel() ? ctaLabel() : null"
        [attr.aria-busy]="ctaLoading() || null"
        (click)="cta.emit()"
        [disabled]="ctaDisabled() || ctaLoading()"
      >
        @if (ctaLoading()) {
          <span class="cart-bar__spinner" aria-hidden="true"></span>
          <span class="sr-only">{{ ctaLabel() }}</span>
        } @else {
          @if (ctaShortLabel(); as short) {
            <span class="cart-bar__cta-long">{{ ctaLabel() }}</span>
            <span class="cart-bar__cta-short">{{ short }}</span>
          } @else {
            {{ ctaLabel() }}
          }
          <app-icon [name]="ctaIcon()" [size]="16" />
        }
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
            <ng-container [ngTemplateOutlet]="linesTemplate()" />
          </div>

          <div class="sheet-breakdown">
            <ng-container [ngTemplateOutlet]="breakdownTemplate()" />
          </div>
        </div>

        <div class="sheet-footer">
          <button
            type="button"
            class="cart-bar__cta cart-bar__cta--full"
            (click)="closeDetail(); cta.emit()"
            [disabled]="ctaDisabled() || ctaLoading()"
          >
            {{ ctaLabel() }}
            <app-icon [name]="ctaIcon()" [size]="16" />
          </button>

          <ng-container [ngTemplateOutlet]="footerTemplate()" />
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

      /* ---------- Variante con «volver» (checkout) ---------- */
      /* Si un total enorme no cabe, el botón baja de línea: el total nunca se
         corta ni se encima. */
      .cart-bar--nav {
        flex-wrap: wrap;
        gap: 8px;
      }

      .cart-bar--nav .cart-bar__summary {
        flex: 1000 0 auto;
        gap: 10px;
      }

      .cart-bar--nav .cart-bar__cta {
        flex: 1 0 auto;
        padding: 0 16px;
      }

      .cart-bar__back {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 44px;
        height: 48px;
        padding: 0;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-lg, 12px);
        background: transparent;
        color: var(--color-primary);
        cursor: pointer;
      }

      .cart-bar__back:focus-visible {
        outline: 2px solid var(--color-ring, var(--color-primary));
        outline-offset: 2px;
      }

      .cart-bar__spinner {
        width: 16px;
        height: 16px;
        border: 2px solid currentColor;
        border-top-color: transparent;
        border-radius: 50%;
        animation: cart-bar-spin 0.8s linear infinite;
      }

      .cart-bar__cta-short {
        display: none;
      }

      @media (max-width: 479.98px) {
        .cart-bar__cta-long {
          display: none;
        }

        .cart-bar__cta-short {
          display: inline;
        }
      }

      @media (max-width: 379.98px) {
        /* Barra del carrito (con WhatsApp y «Entrar» al lado del total): más
           compacta para que el total y el botón no se corten a 360 px. La
           variante --nav (checkout) sobrescribe abajo con sus propios valores. */
        .cart-bar {
          gap: 8px;
        }

        .cart-bar__summary {
          gap: 8px;
        }

        .cart-bar__cta {
          padding: 0 14px;
        }

        .cart-bar--nav {
          gap: 6px;
        }

        .cart-bar--nav .cart-bar__summary {
          gap: 8px;
        }

        .cart-bar--nav .cart-bar__badge {
          width: 32px;
          height: 32px;
        }

        .cart-bar--nav .cart-bar__total {
          font-size: 16px;
        }

        .cart-bar--nav .cart-bar__cta {
          padding: 0 12px;
          font-size: 14px;
        }

        .cart-bar--nav .cart-bar__cta app-icon {
          display: none;
        }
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

      @keyframes cart-bar-spin {
        to {
          transform: rotate(360deg);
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
        :host(:not(.store-bottom-bar--desktop)) {
          display: none;
        }

        /* Escritorio (solo con showOnDesktop): el contenido se alinea con el
           ancho de la tienda y el cajón queda centrado. */
        :host(.store-bottom-bar--desktop) .cart-bar {
          padding-inline: max(24px, calc((100% - 1200px) / 2));
        }

        :host(.store-bottom-bar--desktop) .cart-bar__summary {
          flex: 0 1 auto;
          margin-right: auto;
        }

        :host(.store-bottom-bar--desktop) .sheet-drawer {
          width: min(560px, calc(100% - 48px));
          margin-inline: auto;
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
export class StoreBottomBarComponent {
  private readonly currencyFormat = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);

  readonly itemCount = input.required<number>();
  readonly total = input.required<number>();

  /** Botón principal, en la barra y al pie del cajón. */
  readonly ctaLabel = input.required<string>();
  /** Rótulo para celular angosto; sin él se usa siempre `ctaLabel`. */
  readonly ctaShortLabel = input<string | null>(null);
  readonly ctaIcon = input<string>('arrow-right');
  readonly ctaDisabled = input<boolean>(false);
  readonly ctaLoading = input<boolean>(false);

  /** Visible también en escritorio (≥1024 px); por defecto solo celular/tablet. */
  readonly showOnDesktop = input<boolean>(false);

  /** Con rótulo, la barra muestra la flecha de volver. */
  readonly backLabel = input<string | null>(null);

  readonly linesTemplate = input.required<TemplateRef<unknown>>();
  readonly breakdownTemplate = input.required<TemplateRef<unknown>>();
  /** Acciones extra bajo el botón principal del cajón. */
  readonly footerTemplate = input<TemplateRef<unknown> | null>(null);

  readonly detailOpen = model(false);

  readonly cta = output<void>();
  readonly back = output<void>();

  protected readonly currencyCode = this.currencyFormat.currencyCode;

  readonly itemsLabel = computed<string>(() => {
    const n = this.itemCount();
    return `${n} ${n === 1 ? 'producto' : 'productos'}`;
  });

  readonly summaryAriaLabel = computed<string>(
    () => `Ver detalle del pedido, ${this.itemsLabel()}`,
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

    // Con el cajón abierto el fondo no se desplaza (iOS incluido).
    effect(() => this.lockBodyScroll(this.detailOpen()));

    this.destroyRef.onDestroy(() => {
      if (this.pulseTimer) clearTimeout(this.pulseTimer);
      this.lockBodyScroll(false);
    });
  }

  openDetail(): void {
    if (this.itemCount() === 0) return;
    this.detailOpen.set(true);
  }

  closeDetail(): void {
    this.detailOpen.set(false);
  }

  private lockBodyScroll(lock: boolean): void {
    this.document.body.style.overflow = lock ? 'hidden' : '';
  }
}
