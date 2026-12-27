import {
  Component,
  input,
  output,
  inject,
} from '@angular/core';

import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { CartSummary } from '../models/cart.model';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';

@Component({
  selector: 'app-pos-mobile-footer',
  standalone: true,
  imports: [IconComponent],
  template: `
    <div class="pos-mobile-footer">
      <!-- Row 1: Cart Summary + View Detail Button -->
      <div class="summary-row">
        <div class="cart-summary">
          <div class="cart-icon-wrapper">
            <app-icon name="shopping-cart" [size]="20"></app-icon>
            @if (itemCount() > 0) {
              <span class="cart-badge">
                {{ itemCount() > 99 ? '99+' : itemCount() }}
              </span>
            }
          </div>
          <div class="cart-totals">
            <span class="total-label">Total</span>
            <span class="total-amount">{{
              formatCurrency(cartSummary()?.total || 0)
            }}</span>
            <span class="tax-amount">
              {{ itemCount() }}
              {{ itemCount() === 1 ? 'ítem' : 'ítems' }} ·
              IVA {{ formatCurrency(cartSummary()?.taxAmount || 0) }}
            </span>
          </div>
        </div>

        <button
          class="view-detail-btn"
          (click)="viewCart.emit()"
          [disabled]="itemCount() === 0"
          >
          <span>Ver detalle</span>
          <app-icon name="chevron-up" [size]="16"></app-icon>
        </button>
      </div>

      @if (isQuotationMode()) {
        <!-- Quotation mode: single button -->
        <button
          class="action-btn checkout-btn checkout-btn-full"
          (click)="quote.emit()"
          [disabled]="itemCount() === 0"
          >
          <app-icon name="file-text" [size]="18"></app-icon>
          <span>Crear Cotización</span>
        </button>
      } @else if (isLayawayMode()) {
        <!-- Layaway mode: single button -->
        <button
          class="action-btn checkout-btn checkout-btn-full"
          (click)="layaway.emit()"
          [disabled]="itemCount() === 0"
          >
          <app-icon name="calendar" [size]="18"></app-icon>
          <span>Crear Plan Separé</span>
        </button>
      } @else {
        <!-- Row 2: Secondary Action Buttons -->
        <div class="actions-row">
          <button
            class="action-btn save-btn"
            (click)="saveDraft.emit()"
            [disabled]="itemCount() === 0"
            >
            <app-icon name="clipboard-list" [size]="16"></app-icon>
            <span>{{ isEditMode() ? 'Actualizar' : 'Guardar' }}</span>
          </button>
          <button
            type="button"
            class="action-btn client-btn"
            (click)="selectClient.emit()"
            aria-label="Asignar cliente a la venta"
            >
            <app-icon name="user-plus" [size]="16"></app-icon>
            <span>+ Cliente</span>
          </button>
        </div>
        <!--
          Row 3 — Primary CTA stays Cobrar. The previous label
          "Guardar Orden / Actualizar Orden" on this slot was a regression
          that duplicated the secondary save button copy. Restored to the
          canonical charge copy; the secondary save button above now carries
          the "no cobra" suffix because it persists without payment.
        -->
        <button
          type="button"
          class="action-btn checkout-btn checkout-btn-full checkout-charge"
          (click)="checkout.emit()"
          [disabled]="itemCount() === 0 || isCharging()"
          [attr.aria-busy]="isCharging() ? 'true' : null"
        >
          <app-icon name="credit-card" [size]="18"></app-icon>
          <span>Cobrar {{ formatCurrency(cartSummary()?.total || 0) }}</span>
        </button>
        <!--
          Phase D.3 — Cobrar only when an updated order is sitting in
          readyToPayOrder. Mirrors the desktop cart sidebar.
        -->
        @if (readyToPayOrder() !== null) {
          <button
            type="button"
            class="action-btn checkout-btn checkout-btn-full cobrar-btn"
            (click)="charge.emit()"
            [disabled]="itemCount() === 0 || isCharging()"
            [attr.aria-busy]="isCharging() ? 'true' : null"
            aria-label="Cobrar la orden editada"
          >
            <app-icon name="credit-card" [size]="18"></app-icon>
            <span>Cobrar</span>
          </button>
        }
      }
    </div>
    `,
  styles: [
    `
      :host {
        display: block;
      }

      .pos-mobile-footer {
        position: fixed;
        bottom: 0;
        left: 0;
        right: 0;
        z-index: 40;
        background: rgba(var(--color-surface-rgb, 255, 255, 255), 0.92);
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        border-top: 1px solid var(--color-border);
        padding: 10px 12px;
        padding-bottom: calc(10px + env(safe-area-inset-bottom, 0px));
        display: flex;
        flex-direction: column;
        gap: 10px;
      }

      /* Row 1: Summary */
      .summary-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }

      .cart-summary {
        display: flex;
        align-items: center;
        gap: 10px;
        flex: 1;
        min-width: 0;
      }

      .cart-icon-wrapper {
        position: relative;
        flex-shrink: 0;
        width: 36px;
        height: 36px;
        background: var(--color-primary);
        border-radius: 10px;
        display: flex;
        align-items: center;
        justify-content: center;
        color: var(--color-text-on-primary);
      }

      .cart-badge {
        position: absolute;
        top: -5px;
        right: -5px;
        min-width: 18px;
        height: 18px;
        padding: 0 4px;
        background: var(--color-destructive, #ef4444);
        color: var(--dark-on-fill, white);
        font-size: 10px;
        font-weight: 700;
        border-radius: 9px;
        display: flex;
        align-items: center;
        justify-content: center;
        line-height: 1;
        border: 2px solid var(--color-surface);
      }

      .cart-totals {
        display: flex;
        flex-direction: column;
        min-width: 0;
      }

      .total-label {
        font-size: 11px;
        font-weight: 500;
        color: var(--color-text-secondary);
        line-height: 1;
      }

      .total-amount {
        font-size: 18px;
        font-weight: 800;
        color: var(--vx-primary-text, var(--color-primary));
        line-height: 1.2;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .tax-amount {
        margin-top: 2px;
        font-size: 11px;
        font-weight: 600;
        color: var(--color-text-secondary);
        line-height: 1.1;
      }

      .view-detail-btn {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 8px 14px;
        background: rgba(var(--color-primary-rgb), 0.08);
        border: 1px solid rgba(var(--color-primary-rgb), 0.25);
        border-radius: 20px;
        color: var(--vx-primary-text, var(--color-primary));
        font-size: 13px;
        font-weight: 700;
        cursor: pointer;
        transition: all 0.2s ease;
        flex-shrink: 0;
        white-space: nowrap;
      }

      .view-detail-btn:hover:not(:disabled) {
        background: rgba(var(--color-primary-rgb), 0.16);
        border-color: var(--color-primary);
        color: var(--vx-primary-text, var(--color-primary));
      }

      .view-detail-btn:active:not(:disabled) {
        transform: scale(0.97);
      }

      .view-detail-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
      }

      /* Row 2: Actions */
      .actions-row {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
      }

      .action-btn {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        height: 38px;
        border: none;
        border-radius: 12px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.2s ease;
      }

      .checkout-btn-full {
        width: 100%;
        height: 48px;
        font-size: 15px;
        font-weight: 700;
        box-shadow: 0 4px 12px rgba(var(--color-primary-rgb), 0.3);
      }

      /* CTA principal con monto visible en color primario */
      .checkout-charge {
        background: var(--color-primary);
        box-shadow: 0 6px 16px rgba(var(--color-primary-rgb), 0.35);
      }

      .checkout-charge:hover:not(:disabled) {
        filter: brightness(1.08);
      }

      .action-btn:active:not(:disabled) {
        transform: scale(0.97);
      }

      .action-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
      }

      .save-btn {
        background: var(--color-surface);
        border: 1px solid var(--color-border);
        color: var(--color-text-primary);
      }

      .client-btn {
        background: rgba(var(--color-primary-rgb), 0.08);
        border: 1px solid rgba(var(--color-primary-rgb), 0.24);
        color: var(--vx-primary-text, var(--color-primary));
      }

      .client-btn:hover:not(:disabled) {
        background: rgba(var(--color-primary-rgb), 0.14);
      }

      .save-btn:hover:not(:disabled) {
        background: rgba(var(--color-primary-rgb), 0.06);
        border-color: var(--color-primary);
        color: var(--vx-primary-text, var(--color-primary));
      }

      .checkout-btn {
        background: var(--color-primary);
        color: var(--color-text-on-primary);
      }

      .checkout-btn:hover:not(:disabled) {
        filter: brightness(1.08);
      }

      .cobrar-btn {
        background: var(--color-primary);
        box-shadow: 0 4px 14px rgba(var(--color-primary-rgb), 0.35);
      }

      .cobrar-btn:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 2px;
      }

      /* Tablet: Sync with sidebar width */
      @media (min-width: 768px) and (max-width: 1023px) {
        .pos-mobile-footer {
          left: var(
            --sidebar-width-current,
            var(--sidebar-width-collapsed, 4rem)
          );
        }
      }

      /* iPad and larger - hide this footer */
      @media (min-width: 1024px) {
        .pos-mobile-footer {
          display: none;
        }
      }

      /* Extra small screens */
      @media (max-width: 340px) {
        .total-amount {
          font-size: 16px;
        }

        .view-detail-btn {
          padding: 8px 10px;
          font-size: 12px;
        }

        .action-btn {
          font-size: 12px;
          gap: 6px;
        }
      }
    `,
  ],
})
export class PosMobileFooterComponent {
  private currencyService = inject(CurrencyFormatService);

  readonly cartSummary = input<CartSummary | null>(null);
  readonly itemCount = input<number>(0);
  readonly isTablet = input<boolean>(false);
  readonly isQuotationMode = input<boolean>(false);
  readonly isLayawayMode = input<boolean>(false);
  readonly isEditMode = input<boolean>(false);
  /**
   * Phase D.3 — when non-null, the parent has a fresh order ready to be
   * charged. We render a separate `Cobrar` button mirroring the desktop cart.
   */
  readonly readyToPayOrder = input<unknown>(null);
  readonly isCharging = input<boolean>(false);
  readonly viewCart = output<void>();
  /**
   * Stitch Fase 1 móvil — abre el modal de cliente desde el catálogo sin
   * abrir el carrito. El ítem libre vive en la barra de búsqueda (Fase 3).
   */
  readonly selectClient = output<void>();
  readonly create = output<void>();
  /**
   * CP-POS-CREAR-EDITAR-COBRAR-001 — direct save-draft (skip the
   * checkout shell stepper). The Guardar button persists the order with
   * is_draft=true, requires_payment=false and NEVER opens the payment
   * step. The Cobrar button uses the full shell wizard.
   */
  readonly saveDraft = output<void>();
  readonly checkout = output<void>();
  readonly charge = output<void>();
  readonly quote = output<void>();
  readonly layaway = output<void>();

  formatCurrency(amount: number): string {
    return this.currencyService.format(amount);
  }
}
