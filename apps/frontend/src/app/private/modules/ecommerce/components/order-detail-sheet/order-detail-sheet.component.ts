import {
  ChangeDetectionStrategy,
  Component,
  TemplateRef,
  computed,
  inject,
  input,
  output,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';

import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import {
  CurrencyPipe,
  CurrencyFormatService,
} from '../../../../../shared/pipes/currency';
import {
  OrderLineItemComponent,
  OrderLineItemView,
} from '../order-line-item/order-line-item.component';
import { WhatsappLogoComponent } from '../whatsapp-logo/whatsapp-logo.component';

/** Línea del cajón cuando el padre la entrega como datos (no como plantilla). */
export interface OrderDetailSheetLine {
  key: string;
  view: OrderLineItemView;
  updating?: boolean;
}

/**
 * N de «Tu pedido (N productos)»: unidades, no líneas distintas. Es la misma
 * regla del carrito de la tienda (`item_count = Σ quantity`); la mesa la usa
 * sobre sus líneas para mostrar el mismo número.
 */
export function orderDetailItemCount(
  lines: readonly { view: Pick<OrderLineItemView, 'quantity'> }[],
): number {
  return lines.reduce((sum, line) => sum + line.view.quantity, 0);
}

/**
 * Cajón «Tu pedido (N productos)» que sube desde abajo: velo, asa, encabezado
 * con cerrar, líneas editables (cantidad con −/+ y eliminar), desglose y el
 * botón principal al pie.
 *
 * Presentacional y compartido: lo usan la barra de la tienda en línea
 * (`app-store-bottom-bar`, carrito y checkout) y «Agregar a la cuenta» de la
 * mesa (`app-add-items-modal`). El padre decide cuándo existe (`@if`), es
 * dueño de toda mutación y del bloqueo de scroll del fondo.
 *
 * Líneas: como datos (`lines`, se pintan con `app-order-line-item` compacto y
 * salen por `quantityChange` / `remove`) o como plantilla (`linesTemplate`,
 * tiene prioridad). Desglose: plantilla (`breakdownTemplate`) o, sin ella, una
 * sola fila de total (`totalLabel` + `total`).
 *
 * Posición `fixed`: en la página cubre el viewport; dentro de `app-modal`
 * (contenedor con `transform`) cubre el panel del modal. Variables CSS para el
 * consumidor: `--order-sheet-max-height` (88vh), `--order-sheet-edge-radius`
 * (esquinas inferiores, 0) y `--order-sheet-z` (velo; el cajón va encima).
 */
@Component({
  selector: 'app-order-detail-sheet',
  standalone: true,
  imports: [
    IconComponent,
    CurrencyPipe,
    NgTemplateOutlet,
    OrderLineItemComponent,
    WhatsappLogoComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="sheet-overlay" (click)="closed.emit()" aria-hidden="true"></div>
    <div
      class="sheet-drawer"
      [class.sheet-drawer--pinned-total]="pinTotal()"
      role="dialog"
      aria-modal="true"
      [attr.aria-label]="ariaLabel()"
      [attr.data-currency]="currencyCode()"
    >
      <button
        type="button"
        class="sheet-handle"
        (click)="closed.emit()"
        aria-label="Cerrar detalle"
      ></button>

      <div class="sheet-header">
        <h3 class="sheet-title">
          {{ title() }}
          <span class="sheet-count">({{ itemsLabel() }})</span>
        </h3>
        <button
          type="button"
          class="sheet-close"
          (click)="closed.emit()"
          aria-label="Cerrar"
        >
          <app-icon name="x" [size]="20" />
        </button>
      </div>

      <div class="sheet-body">
        <div class="sheet-lines">
          @if (linesTemplate(); as tpl) {
            <ng-container [ngTemplateOutlet]="tpl" />
          } @else {
            @for (line of lines(); track line.key) {
              <app-order-line-item
                [item]="line.view"
                mode="editable"
                [compact]="true"
                [updating]="!!line.updating"
                [maxQuantity]="maxQuantity()"
                (quantityChange)="quantityChange.emit({ key: line.key, quantity: $event })"
                (remove)="remove.emit(line.key)"
              />
            }
          }
        </div>

        <div class="sheet-breakdown">
          @if (breakdownTemplate(); as tpl) {
            <ng-container [ngTemplateOutlet]="tpl" />
          } @else {
            <div class="sheet-row sheet-row--total">
              <span class="sheet-total-label">{{ totalLabel() }}</span>
              <span class="sheet-total-value" data-testid="order-sheet-total">{{
                total() | currency
              }}</span>
            </div>
          }
        </div>
      </div>

      <div class="sheet-footer">
        <button
          type="button"
          class="sheet-cta"
          data-testid="order-sheet-cta"
          [attr.aria-busy]="ctaLoading() || null"
          (click)="cta.emit()"
          [disabled]="ctaDisabled() || ctaLoading()"
        >
          {{ ctaLabel() }}
          @if (ctaWhatsappLogo()) {
            <app-whatsapp-logo [size]="16" />
          } @else {
            <app-icon [name]="ctaIcon()" [size]="16" />
          }
        </button>

        @if (footerTemplate(); as tpl) {
          <ng-container [ngTemplateOutlet]="tpl" />
        }
      </div>
    </div>
  `,
  styles: [
    `
      :host {
        display: contents;
      }

      .sheet-overlay {
        position: fixed;
        inset: 0;
        z-index: var(--order-sheet-z, 50);
        background: rgba(15, 23, 42, 0.5);
        border-radius: var(--order-sheet-edge-radius, 0);
        animation: sheet-fade 0.2s ease;
      }

      .sheet-drawer {
        position: fixed;
        left: 0;
        right: 0;
        bottom: 0;
        z-index: calc(var(--order-sheet-z, 50) + 1);
        display: flex;
        flex-direction: column;
        max-height: var(--order-sheet-max-height, 88vh);
        background: var(--color-surface);
        border-radius: 20px 20px var(--order-sheet-edge-radius, 0)
          var(--order-sheet-edge-radius, 0);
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
        /* En el panel (html[data-ui-scale]) los botones táctiles se agrandan a
           44 px y el asa se volvía un círculo gris: la barrita de la tienda. */
        min-width: 0;
        min-height: 0;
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

      /* Total siempre visible: solo las líneas se desplazan. */
      .sheet-drawer--pinned-total .sheet-body {
        overflow: hidden;
      }

      .sheet-drawer--pinned-total .sheet-lines {
        flex: 0 1 auto;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
      }

      .sheet-drawer--pinned-total .sheet-breakdown {
        flex-shrink: 0;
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

      .sheet-cta {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        width: 100%;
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

      .sheet-cta:hover:not(:disabled) {
        filter: brightness(1.08);
      }

      .sheet-cta:active:not(:disabled) {
        transform: scale(0.97);
      }

      .sheet-cta:focus-visible {
        outline: 2px solid var(--color-ring, var(--color-primary));
        outline-offset: 2px;
      }

      .sheet-cta:disabled {
        opacity: 0.4;
        cursor: not-allowed;
        box-shadow: none;
      }

      /* Igual que el botón de la barra de la tienda en celulares chicos. */
      @media (max-width: 379.98px) {
        .sheet-cta {
          padding: 0 14px;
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

      @media (prefers-reduced-motion: reduce) {
        .sheet-overlay,
        .sheet-drawer {
          animation: none;
        }
      }
    `,
  ],
})
export class OrderDetailSheetComponent {
  private readonly currencyFormat = inject(CurrencyFormatService);

  /** Cantidad que va en «(N productos)». */
  readonly itemCount = input.required<number>();
  readonly title = input<string>('Tu pedido');
  readonly ariaLabel = input<string>('Detalle de tu pedido');

  readonly lines = input<readonly OrderDetailSheetLine[]>([]);
  /** Con plantilla, el padre pinta las líneas (ignora `lines`). */
  readonly linesTemplate = input<TemplateRef<unknown> | null>(null);
  readonly maxQuantity = input<number | null>(null);

  /** Con plantilla, el padre pinta el desglose (ignora `totalLabel`/`total`). */
  readonly breakdownTemplate = input<TemplateRef<unknown> | null>(null);
  readonly totalLabel = input<string>('Total');
  readonly total = input<number>(0);
  /**
   * Desglose fijo bajo las líneas: si no caben, se desplazan solo las líneas y
   * el total queda a la vista. La tienda conserva el cuerpo entero desplazable.
   */
  readonly pinTotal = input<boolean>(false);

  readonly ctaLabel = input.required<string>();
  readonly ctaIcon = input<string>('arrow-right');
  /** Logo oficial de WhatsApp en lugar de `ctaIcon` (p. ej. «Confirmar por WhatsApp»). */
  readonly ctaWhatsappLogo = input<boolean>(false);
  readonly ctaDisabled = input<boolean>(false);
  readonly ctaLoading = input<boolean>(false);
  /** Acciones extra bajo el botón principal. */
  readonly footerTemplate = input<TemplateRef<unknown> | null>(null);

  readonly closed = output<void>();
  readonly cta = output<void>();
  readonly quantityChange = output<{ key: string; quantity: number }>();
  readonly remove = output<string>();

  protected readonly currencyCode = this.currencyFormat.currencyCode;

  readonly itemsLabel = computed<string>(() => {
    const n = this.itemCount();
    return `${n} ${n === 1 ? 'producto' : 'productos'}`;
  });
}
