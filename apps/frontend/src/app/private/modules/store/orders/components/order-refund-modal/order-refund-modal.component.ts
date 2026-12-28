import {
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
import { catchError, combineLatest, of, Subscription } from 'rxjs';
import { NgClass, NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ModalComponent } from '../../../../../../shared/components';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { SelectorComponent, SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { StepsLineComponent, StepsLineItem } from '../../../../../../shared/components/steps-line/steps-line.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { ReasonChipsComponent } from '../../../../../../shared/components/reason-chips/reason-chips.component';
import {
  applyReason,
  OTHER_REASON_HINT,
  reasonNeedsDetail,
} from '../../../../../../shared/constants/cancel-reasons.constant';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency';
import {
  Order,
  RefundMethod,
  RefundTipMode,
  CreateRefundRequest,
  CreateReturnDecisionRequest,
  InterestOwedAnswer,
  InterestPaidAnswer,
  InterestSeen,
  RefundRecord,
  ReturnDecision,
  ReturnDecisionResult,
  ReturnOptions,
  RefundCalculationResult,
  RefundItemCalculation,
} from '../../interfaces/order.interface';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { pendingRefundTip } from '../../utils/order-refund-tip.util';
import { hasApprovedOnlineAbono } from '../../utils/order-settlement.util';
import { StoreOrdersService } from '../../services/store-orders.service';
import { InventoryService } from '../../../inventory/services/inventory.service';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';
import { MoneyRefundFieldsComponent } from '../order-money-refund-modal/money-refund-fields.component';
import { MoneyRefundForm } from '../order-money-refund-modal/money-refund-form';
import { ReturnDecisionStepComponent, ReturnItemChange } from './return-decision-step.component';
import { InterestAnswer, ReturnInterestQuestionsComponent } from './return-interest-questions.component';
import { returnDecisionLabel } from '../order-return-decisions/order-return-decisions.component';
import {
  asksReplacementSerials,
  asksReturnedSerials,
  blockedAction,
  isDecided,
  isMixedBack,
  MoneyBlocks,
  namesOf,
  productActionLabel,
  ReturnItemState,
} from './return-decision.util';

/**
 * QUI-1317 — motivos rápidos del reembolso. Tocar uno llena «Razón del
 * reembolso», que sigue siendo editable y obligatorio.
 */
export const REFUND_REASON_PRESETS: readonly string[] = [
  'Cliente cambió de opinión',
  'Pedido equivocado',
  'Producto en mal estado',
  'Demora',
  'Agotado',
  'Cobro o pedido doble',
  'Prueba',
  'Otro',
];

/**
 * QUI-1300 — validación pura del valor escrito en «Otro valor» para la propina.
 * Solo acepta pesos enteros (> 0), sin centavos, sin superar ni la propina
 * pendiente ni el saldo disponible según lo cobrado al cliente.
 *
 * Recibe el número canónico que emite el input de moneda compartido
 * (`app-input [currency]`): «5.000» llega como `"5000"` y «5.000,50» como
 * `"5000.5"`, así que el separador de miles nunca se confunde con centavos.
 */
export function parseCustomTipInput(
  raw: string,
  tipPending: number,
  tipRefundable: number,
): { value: number | null; error: string | null } {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { value: null, error: 'Escribe el valor de la propina a devolver.' };
  }
  if (trimmed.startsWith('-')) {
    return { value: null, error: 'El valor debe ser mayor que cero.' };
  }
  if (/[.,]/.test(trimmed)) {
    return {
      value: null,
      error: 'Escribe un valor en pesos enteros, sin centavos.',
    };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      value: null,
      error: 'Escribe solo números en pesos enteros.',
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return { value: null, error: 'El valor debe ser mayor que cero.' };
  }
  if (parsed > tipPending) {
    return {
      value: null,
      error: 'No puede superar la propina pendiente por devolver.',
    };
  }
  if (parsed > tipRefundable) {
    return {
      value: null,
      error: 'Supera el saldo disponible según lo que el cliente pagó.',
    };
  }
  return { value: parsed, error: null };
}

/** Cómo queda la devolución, en palabras de la persona. */
interface ReturnSummaryRow {
  key: 'money' | 'interest' | 'product' | 'cost' | 'order';
  label: string;
  lines: string[];
}

@Component({
  selector: 'app-order-refund-modal',
  standalone: true,
  imports: [
    AppImageDirective,
    NgClass,
    NgTemplateOutlet,
    FormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    SelectorComponent,
    StepsLineComponent,
    TextareaComponent,
    InputComponent,
    ReasonChipsComponent,
    CurrencyPipe,
    MoneyRefundFieldsComponent,
    ReturnDecisionStepComponent,
    ReturnInterestQuestionsComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (closed)="onModalClosed()"
      title="Devolución"
      size="md"
      [fullScreenOnMobile]="true"
    >
      <!-- Steps line: pegada arriba del cuerpo con scroll del app-modal, así
           el usuario siempre ve en qué paso está. Los márgenes negativos
           anulan el padding del cuerpo (px-3 py-2.5 · md:px-5 md:py-4). -->
      <div
        class="sticky -top-2.5 md:-top-4 z-10 -mx-3 -mt-2.5 mb-3 px-3 pt-2.5 pb-2 md:-mx-5 md:-mt-4 md:mb-4 md:px-5 md:pt-3 bg-surface border-b border-border"
      >
        <app-steps-line
          [steps]="steps"
          [currentStep]="currentStep()"
          size="sm"
        />
      </div>

      <!-- Step content: sin alto propio; el scroll lo da el cuerpo del
           app-modal para que header y footer queden siempre visibles. -->
      <div class="space-y-4 min-w-0">

        <!-- ═══ STEP 1: Select Items ═══ -->
        @if (currentStep() === 0) {
          @if (loadError()) {
            <div
              class="p-3 rounded-xl bg-error/10 border border-error/25 text-sm text-error flex flex-wrap items-center justify-between gap-2"
              role="alert"
            >
              <span class="min-w-0 break-words">{{ loadError() }}</span>
              <app-button variant="outline" size="sm" (clicked)="loadItems()">Reintentar</app-button>
            </div>
          } @else if (!itemsLoaded()) {
            <div class="flex items-center justify-center gap-2 py-8 text-sm text-text-secondary" role="status">
              <app-icon name="loader-2" [size]="16" [spin]="true" class="text-primary flex-shrink-0" />
              <span>Cargando ítems…</span>
            </div>
          }

          <!-- Select All -->
          @if (refundItems().length > 0) {
            <div class="flex items-center justify-between gap-3">
              <h4 class="text-sm font-bold text-text-primary min-w-0">¿Qué devuelve el cliente?</h4>
              <button
                type="button"
                (click)="toggleSelectAll()"
                class="flex-shrink-0 min-h-8 px-2.5 inline-flex items-center rounded-xl text-xs font-semibold text-primary-on-tint hover:bg-primary/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              >
                {{ allSelected() ? 'Deseleccionar Todo' : 'Seleccionar Todo' }}
              </button>
            </div>
          }

          <!-- Items List -->
          <div class="space-y-2">
            @for (item of refundItems(); track item.orderItem.id) {
              <div
                class="p-3 rounded-xl border transition-colors cursor-pointer"
                [ngClass]="{
                  'border-primary/25 bg-primary/5': item.selected,
                  'border-border bg-surface hover:border-text-secondary': !item.selected
                }"
                (click)="toggleItem(item.orderItem.id)"
              >
                <!-- La fila es el checkbox accesible; el selector de cantidad
                     queda fuera para no anidar controles interactivos. -->
                <div
                  class="flex items-center gap-3 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                  role="checkbox"
                  tabindex="0"
                  [attr.aria-checked]="item.selected"
                  [attr.aria-label]="item.orderItem.product_name"
                  (keydown.enter)="toggleItem(item.orderItem.id)"
                  (keydown.space)="$event.preventDefault(); toggleItem(item.orderItem.id)"
                >
                  <!-- Checkbox -->
                  <span
                    class="w-5 h-5 rounded-md border-2 flex items-center justify-center flex-shrink-0 transition-colors"
                    [ngClass]="{
                      'border-primary bg-primary text-surface': item.selected,
                      'border-border bg-surface': !item.selected
                    }"
                    aria-hidden="true"
                  >
                    @if (item.selected) {
                      <app-icon name="check" [size]="12" />
                    }
                  </span>

                  <!-- Product Image -->
                  <div class="w-10 h-10 bg-surface rounded-xl flex-shrink-0 flex items-center justify-center border border-border overflow-hidden">
                    @if (item.orderItem.products?.image_url) {
                      <img [appImage]="item.orderItem.products!.image_url" display="112px" alt="" class="w-full h-full object-cover" />
                    } @else {
                      <app-icon name="image" [size]="16" class="text-muted" />
                    }
                  </div>

                  <!-- Product Info -->
                  <div class="flex-1 min-w-0">
                    <p class="text-sm font-semibold text-text-primary break-words">{{ item.orderItem.product_name }}</p>
                    <p class="text-xs text-muted font-mono break-all">SKU: {{ item.orderItem.variant_sku || 'N/A' }}</p>
                    @if (item.alreadyRefunded > 0) {
                      <p class="text-xs text-warning font-medium mt-0.5">
                        {{ item.alreadyRefunded }} ya reembolsado(s)
                      </p>
                    }
                    @if (item.limits.pending_replacement > 0) {
                      <p class="text-xs text-warning font-medium mt-0.5">
                        {{ item.limits.pending_replacement }} por reponer
                      </p>
                    }
                  </div>

                  <!-- Quantity + Price -->
                  <div class="text-right flex-shrink-0">
                    <!-- REFUND OVERHAUL — show EFFECTIVE per-unit price
                         (total_price / quantity), not the LIST price
                         field which for presentations is per-package
                         (e.g. $18,000 per presentation of 12 eggs
                         looks like $18,000 per egg otherwise). -->
                    <p class="text-sm font-bold text-text-primary tabular-nums whitespace-nowrap">
                      {{ effectiveUnitPrice(item) | currency }}
                    </p>
                    <p class="text-xs text-text-secondary tabular-nums whitespace-nowrap">x{{ item.orderItem.quantity }} original</p>
                  </div>
                </div>

                <!-- Quantity selector (shown when selected) -->
                @if (item.selected) {
                  <div
                    class="mt-3 pt-3 border-t border-border flex flex-wrap items-center justify-between gap-2"
                    (click)="$event.stopPropagation()"
                  >
                    <span class="text-xs font-semibold text-text-secondary">Cantidad:</span>
                    <div class="flex items-center gap-2">
                      <button
                        type="button"
                        (click)="decrementQuantity(item.orderItem.id)"
                        class="h-8 w-8 inline-flex items-center justify-center rounded-md border border-border bg-surface text-text-primary hover:bg-text-secondary/10 transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                        [disabled]="item.quantity <= 1"
                        aria-label="Disminuir cantidad"
                      >
                        <app-icon name="minus" [size]="14" />
                      </button>
                      <span class="w-8 text-center font-bold text-sm text-text-primary tabular-nums">{{ item.quantity }}</span>
                      <button
                        type="button"
                        (click)="incrementQuantity(item.orderItem.id)"
                        class="h-8 w-8 inline-flex items-center justify-center rounded-md border border-border bg-surface text-text-primary hover:bg-text-secondary/10 transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                        [disabled]="item.quantity >= item.maxQuantity"
                        aria-label="Aumentar cantidad"
                      >
                        <app-icon name="plus" [size]="14" />
                      </button>
                      <span class="text-xs text-muted tabular-nums">/ {{ item.maxQuantity }}</span>
                    </div>
                  </div>
                }
              </div>
            }
          </div>

          <!-- Paso 8 — estado vacío explícito: la página ya impide abrir
               sin saldo ('hasRefundableBalance'), pero si el modal abre de
               todos modos (estado intermedio de carga), nunca muestra un
               wizard vacío sin explicación. -->
          @if (itemsLoaded() && refundItems().length === 0 && canRefundTipOnly()) {
            <!-- QUI-1300 — todas las líneas ya se devolvieron pero queda
                 propina: el reembolso sigue sin productos. -->
            <div
              class="p-4 rounded-xl border border-border bg-surface flex items-start gap-3"
              role="status"
            >
              <app-icon name="info" [size]="18" class="text-primary mt-0.5 flex-shrink-0" />
              <div class="min-w-0">
                <p class="text-sm font-semibold text-text-primary">Solo queda propina por devolver</p>
                <p class="text-xs text-text-secondary mt-1 tabular-nums">
                  Los productos ya se devolvieron. Quedan
                  <strong class="text-text-primary">{{ ledgerTipPending() | currency }}</strong>
                  de propina: escribe la razón y continúa para devolverla.
                </p>
              </div>
            </div>
          } @else if (itemsLoaded() && refundItems().length === 0) {
            <div
              class="p-4 rounded-xl border border-border bg-surface flex items-start gap-3"
              role="status"
            >
              <app-icon name="info" [size]="18" class="text-muted mt-0.5 flex-shrink-0" />
              <div class="min-w-0">
                @if (hasPendingReplacement()) {
                  <p class="text-sm font-semibold text-text-primary">Productos por reponer</p>
                  <p class="text-xs text-text-secondary mt-1">
                    Lo que queda de esta orden está por reponer. En «Devoluciones», entrégalo o
                    márcalo como «Ya no se repone».
                  </p>
                } @else {
                  <p class="text-sm font-semibold text-text-primary">Sin saldo reembolsable</p>
                  <p class="text-xs text-text-secondary mt-1">
                    Todas las líneas de esta orden ya fueron reembolsadas o
                    canceladas. Cierra este diálogo para volver al detalle.
                  </p>
                }
              </div>
            </div>
          }

          @if (refundItems().length > 0 && canRefundTipOnly() && selectedItems().length === 0) {
            <p class="text-xs text-text-secondary tabular-nums">
              ¿Solo vas a devolver propina? Continúa sin elegir productos
              (quedan {{ ledgerTipPending() | currency }} de propina).
            </p>
          }

          <!-- Reason: QUI-1317 — motivos rápidos encima del campo. -->
          @if (refundItems().length > 0 || canRefundTipOnly()) {
            <div class="space-y-2 min-w-0">
              <app-reason-chips
                [reasons]="reasonPresets"
                [selected]="reason()"
                [disabled]="isProcessing()"
                label="Motivos rápidos de la devolución"
                (picked)="pickReason($event)"
              />
              <app-textarea
                label="Motivo de la devolución"
                [required]="true"
                [ngModel]="reason()"
                (ngModelChange)="reason.set($event)"
                [rows]="2"
                placeholder="Describe el motivo..."
              ></app-textarea>
              @if (reasonIncomplete()) {
                <p role="alert" class="text-xs text-error">{{ otherReasonHint }}</p>
              }
            </div>
          }
        }

        <!-- ═══ STEP 2: qué hacemos con la devolución (QUI-1402) ═══ -->
        @if (currentStep() === 1) {
          <app-return-decision-step
            [items]="selectedItems()"
            [perProduct]="isPerProduct()"
            [isPart]="isPart()"
            [money]="moneyBlocks()"
            [locations]="locationOptions()"
            [isCardRefund]="isCardRefund()"
            (change)="changeItems($event)"
            (perProductChange)="setPerProduct($event)"
            (isPartChange)="setPart($event)"
          />
          @if (interestQuote() && (previewError() || !hasInterestQuote() || interest())) {
            <app-return-interest-questions
              [amounts]="hasInterestQuote() ? interest() : null"
              [error]="previewError()"
              [owed]="interestOwed()"
              [paid]="interestPaid()"
              (answer)="answerInterest($event)"
              (retry)="loadPreview()"
            />
          }
        }

        <!-- ═══ STEP 3: Review & Confirm ═══ -->
        @if (currentStep() === 2) {
          @if (isPartialMoney()) {
            @if (partial.loadError()) {
              <div
                class="p-3 rounded-xl bg-error/10 border border-error/25 text-sm text-error flex flex-wrap items-center justify-between gap-2"
                role="alert"
              >
                <span class="min-w-0 break-words">{{ partial.loadError() }}</span>
                <app-button variant="outline" size="sm" (clicked)="partial.loadOptions()">Reintentar</app-button>
              </div>
            } @else if (!partial.options()) {
              <div class="flex items-center justify-center gap-2 py-8 text-sm text-text-secondary" role="status">
                <app-icon name="loader-2" [size]="16" [spin]="true" class="text-primary flex-shrink-0" />
                <span>Cargando…</span>
              </div>
            } @else if (partial.options()!.blocked_reason) {
              <p class="p-4 rounded-xl border border-border bg-surface text-sm text-text-primary" role="status">
                {{ partial.options()!.blocked_reason }}
              </p>
            } @else {
              <app-money-refund-fields [form]="partial" [disabled]="isProcessing()" />
            }
          } @else if (!movesMoney()) {
            <!-- Sin dinero no hay nada que calcular: basta el resumen. -->
          } @else if (isLoadingPreview()) {
            <div class="flex items-center justify-center gap-2 py-8 text-sm text-text-secondary" role="status">
              <app-icon name="loader-2" [size]="16" [spin]="true" class="text-primary flex-shrink-0" />
              <span>Calculando resumen…</span>
            </div>
          } @else if (previewError()) {
            @let errorMsg = previewError() ?? '';
            <div
              class="p-4 rounded-xl border border-error/25 bg-error/10 flex items-start gap-3"
              role="alert"
            >
              <app-icon name="alert-circle" [size]="18" class="text-error mt-0.5 flex-shrink-0" />
              <div class="flex-1 min-w-0">
                <p class="text-sm font-semibold text-text-primary">No se pudo calcular el resumen</p>
                <p class="text-xs text-text-secondary mt-1 break-words">{{ errorMsg }}</p>
              </div>
            </div>
            <app-button variant="outline" [fullWidth]="true" (clicked)="loadPreview()">
              <app-icon slot="icon" name="rotate-ccw" [size]="16" />
              Reintentar
            </app-button>
          } @else if (preview()) {
            <h4 class="text-sm font-bold text-text-primary">Dinero que se devuelve</h4>

            <!-- Items breakdown -->
            <div class="space-y-2">
              @for (item of preview()!.items; track item.order_item_id) {
                <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 p-2.5 bg-surface rounded-xl border border-border">
                  <div class="min-w-0 flex-1">
                    <p class="text-sm font-semibold text-text-primary break-words">{{ item.product_name }}</p>
                    <p class="text-xs text-text-secondary tabular-nums">{{ item.quantity }} x {{ item.unit_price | currency }}</p>
                  </div>
                  <div class="text-right flex-shrink-0">
                    <p class="text-sm font-bold text-text-primary tabular-nums whitespace-nowrap">{{ item.refund_amount | currency }}</p>
                    @if (item.tax_amount > 0) {
                      <p class="text-xs text-muted tabular-nums whitespace-nowrap">Imp: {{ item.tax_amount | currency }}</p>
                    }
                  </div>
                  <ng-container [ngTemplateOutlet]="routeQuestion" [ngTemplateOutletContext]="{ $implicit: item }" />
                </div>
              }
            </div>

            @for (item of creditRouteItems(); track item.order_item_id) {
              <div class="p-2.5 bg-surface rounded-xl border border-border">
                <p class="text-sm font-semibold text-text-primary break-words mb-2">{{ item.product_name }}</p>
                <ng-container [ngTemplateOutlet]="routeQuestion" [ngTemplateOutletContext]="{ $implicit: item }" />
              </div>
            }

            @if (preview()!.debt_covered; as covered) {
              <p class="text-xs text-text-secondary" data-testid="refund-debt-covered">
                La nota crédito ya bajó {{ covered | currency }} de la deuda por lo que no se entregó.
                {{ effectiveTotalRefund() > 0 ? 'Solo se devuelve el resto.' : 'No queda dinero por devolver.' }}
              </p>
            }

            @if (isTipOnlyRefund()) {
              <p class="text-xs text-text-secondary">
                Reembolso solo de propina: no incluye productos.
              </p>
            }

            <!-- Shipping toggle (sin productos no hay envío proporcional) -->
            @if (!isTipOnlyRefund()) {
              <div class="flex items-center justify-between gap-3 p-3 bg-surface rounded-xl border border-border">
                <div class="min-w-0">
                  <p class="text-sm font-semibold text-text-primary">Incluir envío proporcional</p>
                  <p class="text-xs text-text-secondary tabular-nums">Envío original: {{ order()?.shipping_cost || 0 | currency }}</p>
                </div>
                <button
                  type="button"
                  role="switch"
                  [attr.aria-checked]="includeShipping()"
                  aria-label="Incluir envío proporcional"
                  (click)="toggleShipping()"
                  class="vx-switch relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                  [ngClass]="includeShipping() ? 'bg-primary' : 'bg-border'"
                >
                  <span
                    class="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface shadow-2xs transition"
                    [ngClass]="includeShipping() ? 'translate-x-5' : 'translate-x-0'"
                  ></span>
                </button>
              </div>
            }

            <!-- QUI-1300: opciones de propina (completa, otro valor o ninguna). Sólo si la orden tiene propina. -->
            @if (hasTip()) {
              <div class="p-3 bg-surface rounded-xl border border-border space-y-3">
                <div class="flex items-center justify-between gap-2">
                  <p class="text-sm font-bold text-text-primary">Propina</p>
                  @if (tipPending() <= 0) {
                    <span class="text-xs font-medium text-text-secondary">Ya devuelta por completo</span>
                  }
                </div>

                <!-- Regla 3: muestra cobrada, ya devuelta y lo que queda por devolver. -->
                <div class="grid grid-cols-3 gap-2 p-2 rounded-lg bg-background/60 border border-border text-center">
                  <div class="min-w-0">
                    <p class="text-[11px] text-text-secondary truncate">Cobrada</p>
                    <p class="text-xs sm:text-sm font-bold text-text-primary tabular-nums truncate">
                      {{ tipTotal() | currency }}
                    </p>
                  </div>
                  <div class="min-w-0">
                    <p class="text-[11px] text-text-secondary truncate">Devuelta</p>
                    <p class="text-xs sm:text-sm font-bold text-text-secondary tabular-nums truncate">
                      {{ tipAlreadyRefunded() | currency }}
                    </p>
                  </div>
                  <div class="min-w-0">
                    <p class="text-[11px] text-text-secondary truncate">Por devolver</p>
                    <p class="text-xs sm:text-sm font-bold text-primary-on-tint tabular-nums truncate">
                      {{ tipPending() | currency }}
                    </p>
                  </div>
                </div>

                @if (tipPending() > 0 && tipRefundable() < tipPending()) {
                  <p class="text-xs text-text-secondary tabular-nums">
                    Disponible según lo cobrado: <strong>{{ tipRefundable() | currency }}</strong>
                  </p>
                }

                @if (tipPending() > 0) {
                  <div class="space-y-2" role="radiogroup" aria-label="Cómo devolver la propina">
                    <!-- 1. Devolver completa (por defecto) -->
                    <button
                      type="button"
                      role="radio"
                      [attr.aria-checked]="tipMode() === 'full'"
                      (click)="selectTipMode('full')"
                      class="w-full min-h-11 px-3 py-2 flex items-center justify-between gap-2.5 rounded-xl border text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                      [ngClass]="tipMode() === 'full'
                        ? 'border-primary/35 bg-primary/10 text-primary-on-tint'
                        : 'border-border bg-surface text-text-primary hover:border-text-secondary hover:bg-text-secondary/5'"
                    >
                      <span class="flex items-center gap-2.5 min-w-0">
                        <span
                          class="w-4 h-4 rounded-full border-2 flex items-center justify-center flex-shrink-0"
                          [ngClass]="tipMode() === 'full' ? 'border-primary' : 'border-border'"
                          aria-hidden="true"
                        >
                          @if (tipMode() === 'full') {
                            <span class="w-2 h-2 rounded-full bg-primary"></span>
                          }
                        </span>
                        <span class="min-w-0">
                          <span class="block text-sm font-semibold">Devolver completa</span>
                          <span class="block text-xs text-text-secondary">Toda la propina que falta por devolver</span>
                        </span>
                      </span>
                      <span class="text-sm font-bold tabular-nums whitespace-nowrap flex-shrink-0">
                        {{ tipRefundable() | currency }}
                      </span>
                    </button>

                    <!-- 2. Otro valor -->
                    <div
                      class="rounded-xl border transition-colors"
                      [ngClass]="tipMode() === 'amount'
                        ? 'border-primary/35 bg-primary/5'
                        : 'border-border bg-surface hover:border-text-secondary'"
                    >
                      <button
                        type="button"
                        role="radio"
                        [attr.aria-checked]="tipMode() === 'amount'"
                        (click)="selectTipMode('amount')"
                        class="w-full min-h-11 px-3 py-2 flex items-center justify-between gap-2.5 text-left rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                      >
                        <span class="flex items-center gap-2.5 min-w-0">
                          <span
                            class="w-4 h-4 rounded-full border-2 flex items-center justify-center flex-shrink-0"
                            [ngClass]="tipMode() === 'amount' ? 'border-primary' : 'border-border'"
                            aria-hidden="true"
                          >
                            @if (tipMode() === 'amount') {
                              <span class="w-2 h-2 rounded-full bg-primary"></span>
                            }
                          </span>
                          <span class="min-w-0">
                            <span class="block text-sm font-semibold text-text-primary">Otro valor</span>
                            <span class="block text-xs text-text-secondary">Escribe en pesos enteros cuánto devolver</span>
                          </span>
                        </span>
                        @if (tipMode() === 'amount' && customTipValidation().value !== null) {
                          <span class="text-sm font-bold text-primary-on-tint tabular-nums whitespace-nowrap flex-shrink-0">
                            {{ customTipValidation().value! | currency }}
                          </span>
                        }
                      </button>

                      @if (tipMode() === 'amount') {
                        <!-- m1 — input de moneda compartido: «5.000» son cinco
                             mil pesos (separador de miles de la tienda). -->
                        <div class="px-3 pb-3 pt-1">
                          <app-input
                            label="Valor a devolver"
                            size="sm"
                            [currency]="true"
                            [currencyDecimals]="0"
                            [prefixIcon]="true"
                            placeholder="Ej: 5.000"
                            [ngModel]="customTipModel()"
                            (inputChange)="onCustomTipChange($event)"
                            [error]="customTipError() ?? ''"
                            [helperText]="'Máximo disponible: ' + (tipRefundable() | currency) + ' (pesos enteros, sin centavos)'"
                          >
                            <span slot="prefix-icon" class="text-sm font-semibold text-text-secondary">$</span>
                          </app-input>
                        </div>
                      }
                    </div>

                    <!-- 3. No devolver propina (no aplica si el reembolso es solo de propina) -->
                    @if (!isTipOnlyRefund()) {
                      <button
                        type="button"
                        role="radio"
                        [attr.aria-checked]="tipMode() === 'none'"
                        (click)="selectTipMode('none')"
                        class="w-full min-h-11 px-3 py-2 flex items-center justify-between gap-2.5 rounded-xl border text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                        [ngClass]="tipMode() === 'none'
                          ? 'border-primary/35 bg-primary/10 text-primary-on-tint'
                          : 'border-border bg-surface text-text-primary hover:border-text-secondary hover:bg-text-secondary/5'"
                      >
                        <span class="flex items-center gap-2.5 min-w-0">
                          <span
                            class="w-4 h-4 rounded-full border-2 flex items-center justify-center flex-shrink-0"
                            [ngClass]="tipMode() === 'none' ? 'border-primary' : 'border-border'"
                            aria-hidden="true"
                          >
                            @if (tipMode() === 'none') {
                              <span class="w-2 h-2 rounded-full bg-primary"></span>
                            }
                          </span>
                          <span class="text-sm font-semibold">No devolver propina</span>
                        </span>
                        <span class="text-sm font-semibold text-text-secondary tabular-nums whitespace-nowrap flex-shrink-0">
                          {{ 0 | currency }}
                        </span>
                      </button>
                    }
                  </div>
                }
              </div>
            }

            <!-- Refund method: icono y texto SIEMPRE en la misma línea. -->
            @if (!isOnlyCredit()) {
            <div role="group" aria-labelledby="refund-method-label">
              <p id="refund-method-label" class="text-xs font-semibold text-text-secondary mb-2">Método de reembolso</p>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                @for (method of methodChoices(); track method.value) {
                  <button
                    type="button"
                    [attr.aria-pressed]="refundMethod() === method.value"
                    (click)="selectRefundMethod(method.value)"
                    [disabled]="!method.available"
                    class="w-full min-h-11 px-3 py-2 flex items-center gap-2.5 rounded-xl border text-left transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                    [ngClass]="refundMethod() === method.value
                      ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                      : 'border-border bg-surface text-text-primary enabled:hover:border-text-secondary enabled:hover:bg-text-secondary/10'"
                  >
                    <app-icon
                      [name]="method.icon"
                      [size]="16"
                      class="flex-shrink-0"
                      [ngClass]="refundMethod() === method.value ? 'text-primary-on-tint' : 'text-text-secondary'"
                    />
                    <span class="flex-1 min-w-0">
                      <span class="block text-sm font-semibold break-words">{{ method.label }}</span>
                      @if (!method.available && method.reason_unavailable) {
                        <span class="block text-xs font-normal text-text-secondary mt-0.5 break-words">{{ method.reason_unavailable }}</span>
                      }
                    </span>
                    @if (refundMethod() === method.value) {
                      <app-icon name="check" [size]="16" class="flex-shrink-0 text-primary-on-tint" />
                    }
                  </button>
                }
              </div>
            </div>
            }

            @if (originalPaymentWarning(); as warning) {
              <div class="flex items-start gap-2 p-2.5 rounded-xl bg-warning/10 border border-warning/25 text-xs text-text-primary" role="status">
                <app-icon name="alert-circle" [size]="14" class="text-warning mt-0.5 flex-shrink-0" />
                <span class="min-w-0 break-words">{{ warning }}</span>
              </div>
            }

            @if (voidedPaymentWarning(); as warning) {
              <div class="p-2.5 rounded-xl bg-warning/10 border border-warning/25 text-xs text-text-primary space-y-2" role="alert" data-testid="refund-voided-payment">
                <div class="flex items-start gap-2">
                  <app-icon name="alert-circle" [size]="14" class="text-warning mt-0.5 flex-shrink-0" />
                  <span class="min-w-0 break-words tabular-nums">Pago ya devuelto por {{ paidWithAddi() ? 'Addi' : 'Wompi' }}: {{ warning.amount | currency }}. {{ warning.message }}</span>
                </div>
                <label class="flex items-center gap-2 min-h-11 text-sm font-semibold cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="refund-voided-payment-confirm"
                    [ngModel]="voidedPaymentConfirmed()"
                    (ngModelChange)="voidedPaymentConfirmed.set($event)"
                  />
                  Ya lo revisé: quiero devolver este dinero por otro medio
                </label>
              </div>
            }

            @if (refundMethod() === 'bank_transfer' && bankAccounts().length > 0) {
              <app-selector
                label="Cuenta destino de la transferencia"
                [options]="bankAccountSelectorOptions()"
                [(ngModel)]="selectedBankAccountIdModel"
                (ngModelChange)="selectedBankAccountId.set($event)"
                placeholder="Selecciona cuenta bancaria"
              ></app-selector>
            }

            <!-- Totals: superficie neutra; el único acento es el total. -->
            <div class="p-3 sm:p-4 bg-surface rounded-2xl border border-border space-y-2">
              @if (!isTipOnlyRefund()) {
                <div class="flex justify-between gap-3 text-sm">
                  <span class="text-text-secondary min-w-0">Subtotal</span>
                  <span class="font-semibold text-text-primary tabular-nums whitespace-nowrap">{{ preview()!.subtotal_refund | currency }}</span>
                </div>
                <div class="flex justify-between gap-3 text-sm">
                  <span class="text-text-secondary min-w-0">Impuestos</span>
                  <span class="font-semibold text-text-primary tabular-nums whitespace-nowrap">{{ preview()!.tax_refund | currency }}</span>
                </div>
              }
              @if (preview()!.shipping_refund > 0) {
                <div class="flex justify-between gap-3 text-sm">
                  <span class="text-text-secondary min-w-0">Envío</span>
                  <span class="font-semibold text-text-primary tabular-nums whitespace-nowrap">{{ preview()!.shipping_refund | currency }}</span>
                </div>
              }
              @if (effectiveTipRefund() > 0) {
                <div class="flex justify-between gap-3 text-sm">
                  <span class="text-text-secondary min-w-0">Propina</span>
                  <span class="font-semibold text-text-primary tabular-nums whitespace-nowrap">{{ effectiveTipRefund() | currency }}</span>
                </div>
              }
              @if (preview()!.already_refunded > 0) {
                <div class="flex justify-between gap-3 text-xs pt-2 border-t border-border">
                  <span class="text-muted min-w-0">Ya reembolsado</span>
                  <span class="text-muted tabular-nums whitespace-nowrap">{{ preview()!.already_refunded | currency }}</span>
                </div>
              }
              @if (withholdingReversal() > 0) {
                <!-- QUI-576 (regla A): de caja sale el neto; la retención del
                     cliente agente retenedor se reversa en libros. -->
                <div class="flex justify-between gap-3 text-sm">
                  <span class="text-text-secondary min-w-0">Total devuelto</span>
                  <span class="font-semibold text-text-primary tabular-nums whitespace-nowrap">{{ effectiveTotalRefund() | currency }}</span>
                </div>
                <div class="flex justify-between gap-3 text-sm">
                  <span class="text-text-secondary min-w-0">Retención del cliente (se reversa)</span>
                  <span class="font-semibold text-text-primary tabular-nums whitespace-nowrap">-{{ withholdingReversal() | currency }}</span>
                </div>
                <div class="flex items-center justify-between gap-3 px-3 py-2 rounded-xl bg-primary/10">
                  <span class="text-sm sm:text-base font-bold text-primary-on-tint min-w-0">A devolver al cliente</span>
                  <span class="text-lg sm:text-xl font-bold text-primary-on-tint tabular-nums whitespace-nowrap">
                    {{ effectiveCashRefund() | currency }}
                  </span>
                </div>
              } @else {
                <div class="flex items-center justify-between gap-3 px-3 py-2 rounded-xl bg-primary/10">
                  <span class="text-sm sm:text-base font-bold text-primary-on-tint min-w-0">Total Reembolso</span>
                  <span class="text-lg sm:text-xl font-bold text-primary-on-tint tabular-nums whitespace-nowrap">
                    {{ effectiveTotalRefund() | currency }}
                  </span>
                </div>
              }
              @if (tipLeftBehind() > 0) {
                <div class="flex items-start gap-2 p-2.5 rounded-xl bg-warning/10 border border-warning/25 text-xs text-text-primary">
                  <app-icon name="info" [size]="14" class="text-warning mt-0.5 flex-shrink-0" />
                  <span class="min-w-0 tabular-nums">Quedarán {{ tipLeftBehind() | currency }} de propina sin devolver. La orden no quedará reembolsada por completo.</span>
                </div>
              }
              @if (effectiveIsFullRefund()) {
                <div class="flex items-start gap-2 p-2.5 rounded-xl bg-warning/10 border border-warning/25 text-xs text-text-primary font-medium">
                  <app-icon name="alert-circle" [size]="14" class="text-warning mt-0.5 flex-shrink-0" />
                  <span class="min-w-0">Reembolso total — la orden pasará a estado "reembolsada"</span>
                </div>
              }
              @if (preview()!.interest; as quoted) {
                @if (quoted.refunded > 0) {
                  <div class="flex justify-between gap-3 px-3 text-sm" data-testid="refund-interest">
                    <span class="text-text-secondary min-w-0">Intereses que se devuelven</span>
                    <span class="font-semibold text-text-primary tabular-nums whitespace-nowrap">{{ quoted.refunded | currency }}</span>
                  </div>
                  <div class="flex items-center justify-between gap-3 px-3 py-2 text-sm" data-testid="refund-with-interest">
                    <span class="font-bold text-text-primary min-w-0">Se le devuelve al cliente</span>
                    <span class="font-bold text-text-primary tabular-nums whitespace-nowrap">{{ quoted.customer_refund | currency }}</span>
                  </div>
                }
              }
              @if (balanceAfter() !== null) {
                <div class="flex items-center justify-between gap-3 px-3 py-2 text-sm" data-testid="balance-after">
                  <span class="font-bold text-text-primary min-w-0">El cliente queda debiendo</span>
                  <span class="font-bold text-text-primary tabular-nums whitespace-nowrap">{{ balanceAfter()! | currency }}</span>
                </div>
              }
              @if (creditPreview(); as credit) {
                <div class="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                  <span class="font-semibold text-text-primary min-w-0">Además, saldo a favor</span>
                  <span class="font-bold text-text-primary tabular-nums whitespace-nowrap">{{ credit.interest?.customer_refund ?? credit.total_refund | currency }}</span>
                </div>
                @if (credit.shipping_refund > 0) {
                  <div class="flex justify-between gap-3 px-3 text-xs text-text-secondary" data-testid="credit-shipping">
                    <span class="min-w-0">Incluye envío</span>
                    <span class="tabular-nums whitespace-nowrap">{{ credit.shipping_refund | currency }}</span>
                  </div>
                  <div class="flex justify-between gap-3 px-3 text-xs text-text-secondary" data-testid="total-shipping">
                    <span class="min-w-0">Envío devuelto en total</span>
                    <span class="tabular-nums whitespace-nowrap">{{ preview()!.shipping_refund + credit.shipping_refund | currency }}</span>
                  </div>
                }
                @if (exceedsPaid()) {
                  <div class="flex items-start gap-2 p-2.5 rounded-xl bg-warning/10 border border-warning/25 text-xs text-text-primary" role="alert" data-testid="both-exceed-paid">
                    <app-icon name="alert-circle" [size]="14" class="text-warning mt-0.5 flex-shrink-0" />
                    <span class="min-w-0 tabular-nums">El dinero y el saldo a favor suman más de lo que queda por devolver ({{ preview()!.max_refundable | currency }}).</span>
                  </div>
                }
              }
            </div>
          }

          @if (summary().length > 0) {
            <dl
              class="rounded-2xl border border-border bg-surface divide-y divide-border"
              data-testid="return-summary"
            >
              @for (row of summary(); track row.key) {
                <div class="px-3 py-2.5 sm:px-4 sm:flex sm:gap-3" [attr.data-testid]="'return-summary-' + row.key">
                  <dt class="text-xs font-semibold text-text-secondary sm:w-32 sm:flex-shrink-0 sm:pt-0.5">{{ row.label }}</dt>
                  <dd class="min-w-0">
                    @for (line of row.lines; track line) {
                      <p class="text-sm text-text-primary break-words tabular-nums">{{ line }}</p>
                    }
                  </dd>
                </div>
              }
            </dl>
          }

          @if (isTipOnlyRefund() ? !!preview() : true) {
            <app-textarea
              label="Notas (opcional)"
              [(ngModel)]="notes"
              [rows]="2"
              placeholder="Notas internas de la devolución..."
            ></app-textarea>
          }
        }

        @if (submitError()) {
          <div class="flex items-start gap-2 p-2.5 rounded-xl bg-error/10 border border-error/25 text-xs text-error font-medium" role="alert">
            <app-icon name="alert-circle" [size]="14" class="mt-0.5 flex-shrink-0" />
            <span class="min-w-0 break-words">{{ submitError() }}</span>
          </div>
        }
      </div>

      <!-- Footer: el app-modal ya pone padding y borde superior. En 360 px
           el botón principal baja a su propia fila en vez de desbordar. -->
      <div slot="footer" class="flex flex-wrap items-center justify-end gap-2">
        @if (currentStep() > 0) {
          <app-button variant="outline" class="mr-auto" (clicked)="prevStep()">
            <app-icon slot="icon" name="arrow-left" [size]="16" />
            Atrás
          </app-button>
        }

        <app-button variant="ghost" (clicked)="onModalClosed()">Cancelar</app-button>

        @if (currentStep() < 2) {
          <app-button
            variant="primary"
            (clicked)="nextStep()"
            [disabled]="!canAdvance()"
          >
            Siguiente
            <app-icon slot="icon" name="arrow-right" [size]="16" />
          </app-button>
        } @else {
          <app-button
            variant="primary"
            (clicked)="submitRefund()"
            [disabled]="!canSubmit()"
          >
            {{ submitLabel() }}
          </app-button>
        }
      </div>
    </app-modal>

    <ng-template #routeQuestion let-item>
      @if (item.route_return) {
        <label class="flex basis-full items-center justify-between gap-3 text-sm text-text-primary">
          {{ item.quantity === 1 ? '¿Ya había vuelto con la ruta?' : '¿Cuántas ya habían vuelto con la ruta?' }}
          <select
            class="h-10 rounded-xl border border-border bg-surface px-2 text-sm text-text-primary"
            [attr.data-testid]="'route-return-' + item.order_item_id"
            (change)="setRouteReturn(item.order_item_id, $any($event.target).value)"
          >
            <option value="" [selected]="routeReturnOf(item) === null">Elige</option>
            @for (option of routeReturnOptions(item); track option.value) {
              <option [value]="option.value" [selected]="routeReturnOf(item) === option.value">
                {{ option.label }}
              </option>
            }
          </select>
        </label>
      }
    </ng-template>
  `,
})
export class OrderRefundModalComponent {
  // ── Signal Inputs ───────────────────────────────────────────
  isOpen = input<boolean>(false);
  order = input<Order | null>(null);
  /** QUI-1402 — por qué el pedido no tiene dinero por devolver; `null` si sí tiene. */
  readonly moneyBlockedReason = input<string | null>(null);

  // ── Signal Outputs ──────────────────────────────────────────
  isOpenChange = output<boolean>();
  closed = output<void>();
  /**
   * Emite el estado con el que quedó: `processing` = la pasarela aún no confirma;
   * `stock_pending` = dinero devuelto, pero los productos no volvieron;
   * `settled` = devolución registrada sin mover dinero.
   */
  refundSubmitted = output<string | undefined>();
  /**
   * Se cierra tras un envío con error: pudo dejar un reembolso «En proceso» o
   * «Fallido» en el historial. Se avisa al cerrar porque recargar la orden con el
   * modal abierto lo reinicia y borra el motivo.
   */
  orderStale = output<void>();
  /** La devolución quedó registrada, pero el dinero no salió o falta confirmarlo. */
  readonly moneyFailed = output<string>();
  /** El envío ya había quedado registrado antes: dice qué quedó, que puede no ser lo último elegido. */
  readonly alreadyRecorded = output<string>();

  // ── Services ────────────────────────────────────────────────
  private ordersService = inject(StoreOrdersService);
  private inventoryService = inject(InventoryService);
  private destroyRef = inject(DestroyRef);
  private currency = inject(CurrencyFormatService);

  // ── State ───────────────────────────────────────────────────
  currentStep = signal(0);
  refundItems = signal<ReturnItemState[]>([]);
  readonly loadError = signal<string | null>(null);
  /** Lo que vio la persona: si alguien más decide, el servidor lo dice. */
  private returnVersion: string | undefined;
  /** El mismo envío repetido no mueve nada dos veces. */
  private requestKey = '';
  readonly isPerProduct = signal(false);
  /** Devolver una parte del dinero (`true`), todo (`false`) o sin elegir. */
  readonly isPart = signal<boolean | null>(null);
  readonly partial = new MoneyRefundForm({
    orderId: () => this.order()?.id ?? null,
    format: (value) => this.currency.format(value),
    getMoneyRefundOptions: (id) => this.ordersService.getMoneyRefundOptions(id),
    previewMoneyRefund: (id, dto) => this.ordersService.previewMoneyRefund(id, dto),
  });
  /** Saldo a favor de unos productos cuando otros se devuelven en dinero. */
  readonly creditPreview = signal<RefundCalculationResult | null>(null);
  // Paso 8 — true cuando el cruce con refunds ya resolvió (con o sin
  // saldo): distingue "cargando" de "sin saldo reembolsable" para el
  // estado vacío explícito del paso 1.
  itemsLoaded = signal(false);
  reason = signal('');
  readonly reasonPresets = REFUND_REASON_PRESETS;
  /** QUI-1349 — «Otro» exige contar qué pasó. */
  readonly reasonIncomplete = computed(() => reasonNeedsDetail(this.reason()));
  readonly otherReasonHint = OTHER_REASON_HINT;

  pickReason(reason: string): void {
    this.reason.set(applyReason(this.reason(), reason, REFUND_REASON_PRESETS));
  }
  notes = '';
  includeShipping = signal(false);
  /** QUI-1300 — modo de propina: 'full' (por defecto), 'amount' o 'none'. */
  tipMode = signal<RefundTipMode>('full');
  /**
   * Valor de «Otro valor» tal como lo emite el input de moneda compartido:
   * el número canónico serializado (`"5000"`), o `''` si el campo está vacío.
   */
  customTipRaw = signal('');
  /** Valor numérico que se pinta en el input de moneda (`null` = vacío). */
  readonly customTipModel = computed(() => {
    const raw = this.customTipRaw().trim();
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  });
  /**
   * QUI-1300 — propina que falta por devolver según los reembolsos de la
   * orden (completados o en curso). Se conoce desde el paso 1, antes de
   * cotizar, para permitir el reembolso solo de propina.
   */
  readonly ledgerTipPending = signal(0);
  /** Error al enviar el reembolso (ej. carrera concurrente o validación del servidor). */
  submitError = signal<string | null>(null);
  private previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Propina cobrada en la orden (0 sin propina). */
  readonly orderTip = computed(() => Number(this.order()?.tip_amount ?? 0) || 0);
  readonly hasTip = computed(() => this.orderTip() > 0);
  /** QUI-1300 — queda propina por devolver: se puede reembolsar sin productos. */
  readonly canRefundTipOnly = computed(
    () => this.hasTip() && this.ledgerTipPending() > 0,
  );
  refundMethod = signal<RefundMethod>('original_payment');
  private submitFailed = false;
  private itemsRequest: Subscription | null = null;
  private creditRequest: Subscription | null = null;
  /** QUI-1359 — solo vale la última cotización pedida. */
  private previewRequest: Subscription | null = null;
  /** QUI-1359 — la persona aceptó devolver por otro medio un pago que Wompi ya anuló. */
  readonly voidedPaymentConfirmed = signal(false);
  preview = signal<RefundCalculationResult | null>(null);
  /** QUI-576 (regla A) — retención sufrida que la devolución reversa (0 sin retención). */
  readonly withholdingReversal = computed(() =>
    Number(this.preview()?.withholding_reversal ?? 0),
  );
  /** QUI-576 — dinero que se entrega al cliente: el neto (`cash_refund`). */
  readonly cashRefund = computed(() => {
    const preview = this.preview();
    if (!preview) return 0;
    return Number(preview.cash_refund ?? preview.total_refund);
  });
  /** QUI-1300 — propina cobrada en la orden (del preview si llegó, si no de la orden). */
  readonly tipTotal = computed(() => {
    const preview = this.preview();
    return preview?.tip_total != null ? Number(preview.tip_total) : this.orderTip();
  });
  /** QUI-1300 — propina ya devuelta en reembolsos previos. */
  readonly tipAlreadyRefunded = computed(() =>
    Number(this.preview()?.tip_already_refunded ?? 0),
  );
  /** QUI-1300 — propina que falta por devolver en la orden. */
  readonly tipPending = computed(() => {
    const preview = this.preview();
    if (preview?.tip_pending != null) return Number(preview.tip_pending);
    return Math.max(
      0,
      Math.round((this.tipTotal() - this.tipAlreadyRefunded()) * 100) / 100,
    );
  });
  /** QUI-1300 — máximo devolvible en este reembolso («Completa»). */
  readonly tipRefundable = computed(() => {
    const preview = this.preview();
    return preview?.tip_refundable != null
      ? Number(preview.tip_refundable)
      : this.tipPending();
  });
  /** Validación en vivo de «Otro valor». */
  readonly customTipValidation = computed(() =>
    this.tipMode() === 'amount' && this.tipPending() > 0
      ? parseCustomTipInput(
          this.customTipRaw(),
          this.tipPending(),
          this.tipRefundable(),
        )
      : { value: null, error: null },
  );
  readonly customTipError = computed(() => this.customTipValidation().error);
  readonly isTipInputInvalid = computed(
    () =>
      this.hasTip() &&
      this.tipPending() > 0 &&
      this.tipMode() === 'amount' &&
      this.customTipError() !== null,
  );
  /** Propina efectiva que devuelve este reembolso (actualización inmediata al cambiar opción o valor). */
  readonly effectiveTipRefund = computed(() => {
    if (!this.hasTip() || this.tipPending() <= 0) return 0;
    const mode = this.tipMode();
    if (mode === 'none') return 0;
    if (mode === 'full') return this.tipRefundable();
    return this.customTipValidation().value ?? 0;
  });
  /** Compatibilidad con pruebas existentes. */
  readonly tipRefund = computed(() => this.effectiveTipRefund());
  /** Total en tiempo real al cambiar opción o valor de propina (Regla 4). */
  readonly effectiveTotalRefund = computed(() => {
    const preview = this.preview();
    if (!preview) return 0;
    const previewTipCents = Math.round(Number(preview.tip_refund ?? 0) * 100);
    const liveTipCents = Math.round(this.effectiveTipRefund() * 100);
    if (previewTipCents === liveTipCents) return Number(preview.total_refund);
    const productsCents =
      Math.round(Number(preview.subtotal_refund || 0) * 100) +
      Math.round(Number(preview.tax_refund || 0) * 100) +
      Math.round(Number(preview.shipping_refund || 0) * 100);
    return (productsCents + liveTipCents) / 100;
  });
  readonly effectiveCashRefund = computed(() => {
    const totalCents = Math.round(this.effectiveTotalRefund() * 100);
    const whCents = Math.round(this.withholdingReversal() * 100);
    return Math.max(0, totalCents - whCents) / 100;
  });
  /** Propina pendiente que quedará sin devolver tras este reembolso (Regla 8). */
  readonly tipLeftBehind = computed(() => {
    if (!this.hasTip() || this.tipPending() <= 0) return 0;
    return Math.max(
      0,
      Math.round((this.tipPending() - this.effectiveTipRefund()) * 100) / 100,
    );
  });
  readonly effectiveIsFullRefund = computed(() => {
    const preview = this.preview();
    if (!preview) return false;
    if (this.tipLeftBehind() > 0) return false;
    return preview.is_full_refund || this.bothMoneyCloseOrder();
  });
  readonly hasPendingReplacement = signal(false);
  /** Unidades ya reembolsadas por línea. */
  private readonly refundedUnits = signal<ReadonlyMap<number, number>>(new Map());
  /** El dinero y el saldo a favor se cotizan aparte: juntos pueden cubrir todo el pedido. */
  private readonly bothMoneyCloseOrder = computed(() => {
    if (!this.hasBothMoney()) return false;
    const money = [...this.refundLines(), ...this.creditLines()];
    return (this.order()?.order_items ?? [])
      .filter((item) => !item.cancelled_at)
      .every((item) => {
        const now = money.find((row) => row.orderItem.id === item.id)?.quantity ?? 0;
        return (this.refundedUnits().get(item.id) ?? 0) + now >= item.quantity;
      });
  });
  /** Cada parte cabe sola, pero juntas pasan de lo pagado: la segunda fallaría tras salir el dinero. */
  readonly exceedsPaid = computed(() => {
    const preview = this.preview();
    const credit = this.creditPreview();
    if (!preview || !credit || !this.hasBothMoney()) return false;
    const cents = (value: number) => Math.round(Number(value) * 100);
    return (
      cents(this.effectiveTotalRefund()) + cents(credit.total_refund) >
      cents(preview.max_refundable) + 1
    );
  });
  /** Líneas a saldo a favor que preguntan si ya habían vuelto con la ruta. */
  readonly creditRouteItems = computed(() =>
    (this.creditPreview()?.items ?? []).filter((item) => item.route_return),
  );
  /**
   * m5 — la cotización vigente corresponde a la propina elegida. Con retención
   * del cliente, «A devolver al cliente» resta la reversa de esa cotización:
   * si la propina cambió y la nueva cotización no ha llegado (debounce o
   * petición en curso), lo que se ve no es lo que se entregaría.
   */
  readonly previewMatchesTip = computed(() => {
    const preview = this.preview();
    if (!preview) return false;
    return (
      Math.round(Number(preview.tip_refund ?? 0) * 100) ===
      Math.round(this.effectiveTipRefund() * 100)
    );
  });
  /**
   * QUI-1359 — Wompi solo devuelve el pago completo. Se avisa al elegir «Pago
   * original» con una parte de la venta, no después de enviar; la cotización
   * vigente trae el motivo.
   */
  readonly originalPaymentWarning = computed(() => {
    const block = this.preview()?.original_payment_block;
    if (!block || this.effectiveMethod() !== 'original_payment') return null;
    return block.code === 'REFUND_GATEWAY_FULL_ONLY_001'
      ? '«Pago original» solo sirve para devolver el pago completo: todos los productos, el envío y la propina, en una venta con un solo pago y sin devoluciones previas. Para devolver una parte, elige otro método.'
      : block.message;
  });
  /** QUI-1359 — Wompi ya devolvió un pago de la venta; por «Pago original» no sale otra vez. */
  readonly voidedPaymentWarning = computed(() =>
    this.effectiveMethod() === 'original_payment'
      ? null
      : (this.preview()?.voided_payment ?? null),
  );
  readonly canSubmit = computed(() => {
    if (this.isProcessing()) return false;
    if (!this.isTipOnlyRefund()) {
      if (!this.areItemsDecided()) return false;
      if (this.isPartialMoney()) return this.partial.isReady();
      if (!this.movesMoney()) return true;
      if (this.hasBothMoney() && (!this.creditPreview() || this.exceedsPaid())) return false;
    }
    return this.isMoneyReady();
  });
  private readonly isMoneyReady = computed(
    () =>
      (this.voidedPaymentWarning() === null || this.voidedPaymentConfirmed()) &&
      this.originalPaymentWarning() === null &&
      this.isInterestAnswered() &&
      // Lo que se devuelve con intereses lo dice el servidor: espera su cuenta.
      (!this.preview()?.interest || this.previewMatchesTip()) &&
      !!this.preview() &&
      !this.isLoadingPreview() &&
      // La cotización anterior sigue guardada, pero no es la de lo elegido ahora.
      this.previewError() === null &&
      !this.isTipInputInvalid() &&
      [...(this.preview()?.items ?? []), ...this.creditRouteItems()].every(
        (item) => !item.route_return || this.routeReturnOf(item) !== null,
      ) &&
      // QUI-1383 — la nota ya descontó todo de la deuda: no sale dinero.
      !(this.preview()?.debt_covered && this.effectiveTotalRefund() <= 0) &&
      // Sin productos, el reembolso solo existe si devuelve propina.
      (!this.isTipOnlyRefund() || this.effectiveTipRefund() > 0) &&
      (this.withholdingReversal() <= 0 || this.previewMatchesTip()),
  );
  /** QUI-1376 — por línea, cuántas de las reembolsadas volvieron con la ruta. */
  private readonly routeReturns = signal<Readonly<Record<number, number>>>({});
  isLoadingPreview = signal(false);
  // REFUND OVERHAUL — previewError replaces the silent swallow that
  // left step 3 empty when the POST /flow/refund/preview failed. The
  // error message from the backend is shown verbatim with a Reintentar
  // button so the operator can recover without leaving the modal.
  previewError = signal<string | null>(null);
  isProcessing = signal(false);
  locations = signal<
    { id: number; name: string; code: string; is_default?: boolean }[]
  >([]);
  // REFUND OVERHAUL — methods + bank_accounts populated from the new
  // /store/orders/:id/flow/refund/available-methods endpoint. Replaces
  // the hardcoded `refundMethods` array; the dropdown reflects what the
  // store can ACTUALLY execute (no more options that 400 at submit).
  availableMethods = signal<
    {
      value: RefundMethod;
      label: string;
      icon: string;
      available: boolean;
      reason_unavailable?: string;
    }[]
  >([]);
  bankAccounts = signal<{ id: number; label: string }[]>([]);
  // Hotfix post-PR-576: el `bankAccountByOrderItem` era estado muerto
  // (declarado y reseteado, sin setter ni template que lo usara). Lo
  // reemplazamos por una selección simple: cuando `refund_method ===
  // 'bank_transfer'`, el operador elige UNA cuenta y esa va en el payload.
  // El backend persiste `refund_items.bank_account_id` por línea.
  readonly selectedBankAccountId = signal<number | null>(null);
  // `app-selector` es ControlValueAccessor: necesita un ngModel. Esta
  // propiedad espejo existe solo para alimentar el two-way binding;
  // la fuente de verdad es `selectedBankAccountId`.
  readonly selectedBankAccountIdModel = signal<number | null>(null);

  // Selector options para el dropdown de cuenta bancaria.
  readonly bankAccountSelectorOptions = computed(() =>
    this.bankAccounts().map((b) => ({ value: b.id, label: b.label })),
  );

  steps: StepsLineItem[] = [
    { label: 'Ítems' },
    { label: 'Decisión' },
    { label: 'Confirmar' },
  ];

  /**
   * Por dónde sale el dinero. La billetera es ahora «Dejar saldo a favor»; solo se
   * ofrece aquí al devolver únicamente la propina.
   */
  readonly methodChoices = computed(() =>
    this.availableMethods().filter(
      (method) => method.value !== 'store_credit' || this.isTipOnlyRefund(),
    ),
  );

  private readonly orderId = computed(() => this.order()?.id ?? null);

  constructor() {
    // Solo al abrir o al cambiar de orden: una relectura en vivo de la misma
    // orden no borra lo que la persona ya eligió (QUI-1368).
    effect(() => {
      this.orderId();
      if (!this.isOpen()) return;
      untracked(() => {
        this.resetState();
        this.loadLocations();
        this.loadItems();
        this.loadAvailableMethods();
      });
    });
    // QUI-1398 — con la devolución decidida se consultan los intereses para preguntar por ellos.
    effect(() => {
      const quote = this.interestQuote();
      if (quote === null || this.currentStep() !== 1) return;
      untracked(() => {
        if (this.quotedReturn() !== quote) this.loadPreview();
      });
    });
    this.destroyRef.onDestroy(() => {
      this.clearPreviewDebounce();
      this.partial.cancel();
    });
  }

  // ── Computed ────────────────────────────────────────────────

  readonly selectedItems = computed(() => {
    const isPart = this.isPart() === true && !this.isPerProduct();
    return this.refundItems()
      .filter((item) => item.selected)
      .map((item) => ({ ...item, isPart: isPart && item.decision === 'refund' }));
  });

  // ── QUI-1402 — la decisión ──────────────────────────────────

  readonly moneyBlocks = computed<MoneyBlocks>(() => {
    const order_reason = this.moneyBlockedReason();
    const methods = this.availableMethods();
    const direct = methods.filter((method) => method.value !== 'store_credit');
    const credit = methods.find((method) => method.value === 'store_credit');
    return {
      refund:
        order_reason ??
        (direct.length > 0 && direct.every((method) => !method.available)
          ? (direct[0].reason_unavailable ?? 'No hay por dónde devolver el dinero.')
          : null),
      store_credit:
        order_reason ??
        (credit && !credit.available
          ? (credit.reason_unavailable ?? 'No está disponible para este pedido.')
          : null),
    };
  });

  readonly paidWithAddi = computed(() =>
    (this.order()?.payments ?? []).some(
      (payment) => payment.store_payment_method?.system_payment_method?.type === 'addi',
    ),
  );

  /** Un solo pago con tarjeta y sin devoluciones previas: Wompi solo lo devuelve completo. */
  readonly isCardRefund = computed(() => {
    const paid = (this.order()?.payments ?? []).filter((payment) => payment.state === 'succeeded');
    return (
      this.refundedUnits().size === 0 &&
      paid.length === 1 &&
      paid[0].store_payment_method?.system_payment_method?.type === 'wompi' &&
      this.availableMethods().some((m) => m.value === 'original_payment' && m.available)
    );
  });

  readonly isPartialMoney = computed(() => this.selectedItems().some((item) => item.isPart));
  private readonly refundLines = computed(() =>
    this.isPartialMoney() ? [] : this.selectedItems().filter((i) => i.decision === 'refund'),
  );
  private readonly creditLines = computed(() =>
    this.selectedItems().filter((i) => i.decision === 'store_credit'),
  );
  readonly hasBothMoney = computed(
    () => this.refundLines().length > 0 && this.creditLines().length > 0,
  );
  readonly isOnlyCredit = computed(
    () => this.creditLines().length > 0 && this.refundLines().length === 0,
  );
  /** Devuelve completas algunas líneas (o solo la propina): se cotiza en el servidor. */
  readonly movesMoney = computed(
    () => this.isTipOnlyRefund() || this.refundLines().length + this.creditLines().length > 0,
  );
  private readonly effectiveMethod = computed<RefundMethod>(() =>
    this.isOnlyCredit() ? 'store_credit' : this.refundMethod(),
  );
  private readonly areItemsDecided = computed(
    () =>
      this.selectedItems().every((item) => isDecided(item, this.moneyBlocks())) &&
      (this.isPerProduct() || !isMixedBack(this.selectedItems())) &&
      (this.isPerProduct() || this.isPart() !== null ||
        !this.selectedItems().some((item) => item.decision === 'refund')),
  );

  // ── QUI-1398 — intereses de una venta a crédito ─────────────

  readonly interestOwed = signal<InterestOwedAnswer | null>(null);
  readonly interestPaid = signal<InterestPaidAnswer | null>(null);
  /** Lo que se cotizó: si cambia lo elegido, los intereses que se ven ya no son esos. */
  private readonly quotedReturn = signal<string | null>(null);
  /**
   * Devolución por la que hay que preguntar los intereses; `null` si la venta no los
   * tiene o no se devuelven productos en dinero o saldo a favor.
   */
  readonly interestQuote = computed<string | null>(() => {
    const order = this.order();
    if (
      order?.payment_form !== '2' ||
      order.total_with_interest == null ||
      !(Number(order.interest_rate) > 0)
    ) {
      return null;
    }
    if (this.isTipOnlyRefund() || !this.movesMoney() || !this.areItemsDecided()) return null;
    return JSON.stringify(
      [...this.refundLines(), ...this.creditLines()].map((item) => [
        item.orderItem.id, item.quantity, item.decision, item.inventoryAction, item.locationId,
      ]),
    );
  });
  readonly hasInterestQuote = computed(
    () =>
      this.interestQuote() !== null &&
      this.quotedReturn() === this.interestQuote() &&
      !!this.preview() &&
      !this.isLoadingPreview() &&
      this.previewError() === null &&
      (!this.hasBothMoney() || !!this.creditPreview()),
  );
  /** Los de toda la devolución: lo que sale en dinero y lo que queda a favor. */
  readonly interest = computed<InterestSeen | null>(() => {
    const parts = [this.preview()?.interest, this.creditPreview()?.interest].filter((part) => !!part);
    if (parts.length === 0) return null;
    const sum = (key: keyof InterestSeen) =>
      parts.reduce((cents, part) => cents + Math.round(Number(part[key]) * 100), 0) / 100;
    return { owed: sum('owed'), paid: sum('paid') };
  });
  private readonly isInterestAnswered = computed(() => {
    if (this.interestQuote() !== null && !this.hasInterestQuote()) return false;
    const interest = this.interest();
    return (
      !interest ||
      ((interest.owed <= 0 || this.interestOwed() !== null) &&
        (interest.paid <= 0 || this.interestPaid() !== null))
    );
  });
  /** Lo que el cliente queda debiendo, según el servidor. El saldo a favor se cotiza de último. */
  readonly balanceAfter = computed<number | null>(
    () =>
      this.creditPreview()?.interest?.balance_after ??
      this.preview()?.interest?.balance_after ??
      null,
  );

  answerInterest({ owed, paid }: InterestAnswer): void {
    this.submitError.set(null);
    if (owed) this.interestOwed.set(owed);
    if (paid) this.interestPaid.set(paid);
  }

  /** Solo viaja la respuesta de una pregunta que se hizo. */
  private interestAnswers(): Pick<CreateRefundRequest, 'interest_owed' | 'interest_paid'> {
    const interest = this.interest();
    const owed = this.interestOwed();
    const paid = this.interestPaid();
    return {
      ...(interest && interest.owed > 0 && owed ? { interest_owed: owed } : {}),
      ...(interest && interest.paid > 0 && paid ? { interest_paid: paid } : {}),
    };
  }

  private interestLines(): string[] {
    const parts = [this.preview()?.interest, this.creditPreview()?.interest].filter((part) => !!part);
    const line = (key: 'forgiven' | 'kept_owed' | 'refunded' | 'kept_paid', text: string) => {
      const value = parts.reduce((cents, part) => cents + Math.round(Number(part[key]) * 100), 0) / 100;
      return value > 0 ? [`${text}: ${this.currency.format(value)}.`] : [];
    };
    return [
      ...line('forgiven', 'Se le quitan'),
      ...line('kept_owed', 'Los sigue debiendo'),
      ...line('refunded', 'Se le devuelven'),
      ...line('kept_paid', 'Los conserva la tienda'),
    ];
  }

  readonly submitLabel = computed(() => {
    if (this.isProcessing()) return 'Procesando…';
    if (this.isPartialMoney()) {
      const preview = this.partial.preview();
      return preview ? `Devolver ${this.currency.format(preview.cash)}` : 'Devolver dinero';
    }
    return this.isTipOnlyRefund() ? 'Devolver propina' : 'Confirmar devolución';
  });

  /** Cuánto dinero sale, qué se repone, quién lo asume y cómo queda el pedido. */
  readonly summary = computed<ReturnSummaryRow[]>(() => {
    const items = this.selectedItems();
    const is_waiting = this.isPartialMoney()
      ? !this.partial.isReady()
      : this.movesMoney() &&
        (!this.preview() ||
          this.isLoadingPreview() ||
          this.previewError() !== null ||
          (this.hasBothMoney() && !this.creditPreview()));
    if (items.length === 0 || is_waiting) return [];
    const by = (decision: ReturnItemState['decision']) =>
      items.filter((item) => item.decision === decision);
    const replaced = by('replace');
    const now = replaced.filter((item) => !item.replaceLater);
    const later = replaced.filter((item) => item.replaceLater);
    const assumed = by('customer_assumes');

    const money: string[] = [];
    const part = this.isPartialMoney() ? this.partial.preview() : null;
    if (part) {
      money.push(this.moneyLine(part.cash, this.partial.method()!));
    } else if (this.movesMoney()) {
      money.push(
        this.moneyLine(
          this.preview()?.interest?.customer_refund ?? this.effectiveCashRefund(),
          this.effectiveMethod(),
        ),
      );
      const credit = this.creditPreview();
      if (this.hasBothMoney() && credit) {
        money.push(
          this.moneyLine(
            Number(credit.interest?.customer_refund ?? credit.cash_refund ?? credit.total_refund),
            'store_credit',
          ),
        );
      }
    } else {
      money.push('No sale dinero.');
    }

    const product: string[] = [];
    if (now.length > 0) product.push(`Se repone: ${namesOf(now)}.`);
    if (later.length > 0) product.push(`Queda por reponer: ${namesOf(later)}.`);
    for (const item of items) {
      if (item.inventoryAction) {
        product.push(`${namesOf([item])}: ${productActionLabel(item, item.inventoryAction).toLowerCase()}.`);
      }
    }

    const cost: string[] = [];
    if (this.movesMoney() || (part && this.partial.orderEffect() === 'discount')) {
      cost.push('La tienda asume el dinero devuelto.');
    }
    if (replaced.length > 0) cost.push('La tienda asume el costo de reponer.');
    if (assumed.length > 0) cost.push(`El cliente asume: ${namesOf(assumed)}.`);
    if (part && this.partial.orderEffect() === 'owed') cost.push('El cliente lo sigue debiendo.');

    const interest = this.movesMoney() ? this.interestLines() : [];
    return [
      { key: 'money', label: 'Dinero', lines: money },
      ...(interest.length > 0
        ? [{ key: 'interest' as const, label: 'Intereses', lines: interest }]
        : []),
      { key: 'product', label: 'Producto', lines: product },
      { key: 'cost', label: 'Quién lo asume', lines: cost },
      { key: 'order', label: 'El pedido', lines: [this.orderLine()] },
    ];
  });

  private moneyLine(amount: number, method: RefundMethod): string {
    const value = this.currency.format(amount);
    if (method === 'store_credit') return `Quedan ${value} a favor del cliente.`;
    if (method === 'original_payment') return `Se devuelven ${value} al pago original.`;
    return `Se devuelven ${value} ${method === 'cash' ? 'en efectivo' : 'por transferencia'}.`;
  }

  private orderLine(): string {
    const part = this.isPartialMoney() ? this.partial.preview() : null;
    if (part) {
      const effect = this.partial.orderEffect()!;
      if (effect === 'discount' && part.discount_closes_order) return 'Se cierra como reembolsado.';
      const { total, balance } = part[effect];
      return `Queda en ${this.currency.format(total)}, con saldo de ${this.currency.format(balance)}.`;
    }
    if (!this.movesMoney()) return 'Queda igual: no cambia lo vendido, lo pagado ni lo que debe.';
    const balance = this.balanceAfter();
    const owes = balance === null ? '' : ` El cliente queda debiendo ${this.currency.format(balance)}.`;
    return (
      (this.effectiveIsFullRefund()
        ? 'Queda reembolsado por completo.'
        : 'Baja lo devuelto y lo demás sigue igual.') + owes
    );
  }

  /** QUI-1300 — reembolso sin productos: solo devuelve propina pendiente. */
  readonly isTipOnlyRefund = computed(() => this.selectedItems().length === 0);

  readonly allSelected = computed(() => {
    const items = this.refundItems();
    return items.length > 0 && items.every((i) => i.selected);
  });

  readonly locationOptions = computed<SelectorOption[]>(() =>
    this.locations().map((l) => ({ value: l.id, label: `${l.name} (${l.code})` })),
  );

  readonly canAdvance = computed(() => {
    const step = this.currentStep();
    if (step === 0) {
      return (
        (this.selectedItems().length > 0 || this.canRefundTipOnly()) &&
        this.reason().trim().length >= 3 &&
        !this.reasonIncomplete()
      );
    }
    if (step === 1) return this.areItemsDecided() && this.isInterestAnswered();
    return true;
  });

  // ── Methods ─────────────────────────────────────────────────

  /** Lo que se puede devolver de cada línea lo calcula el servidor. */
  loadItems(): void {
    const order = this.order();
    this.loadError.set(null);
    if (!order?.order_items || !order.id) {
      this.itemsLoaded.set(true);
      return;
    }
    const orderId = String(order.id);
    this.itemsRequest?.unsubscribe();
    this.itemsRequest = combineLatest([
      this.ordersService
        .getOrderRefunds(orderId)
        .pipe(catchError(() => of([] as RefundRecord[]))),
      this.ordersService.getReturnOptions(orderId),
    ])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ([refunds, options]) => {
          const list = Array.isArray(refunds) ? refunds : [];
          this.ledgerTipPending.set(pendingRefundTip(order.tip_amount, list));
          const refundedMap = new Map<number, number>();
          for (const refund of list) {
            if (refund.state !== 'completed') continue;
            for (const ri of refund.refund_items || []) {
              refundedMap.set(
                ri.order_item_id,
                (refundedMap.get(ri.order_item_id) || 0) + ri.quantity,
              );
            }
          }
          this.refundedUnits.set(refundedMap);
          this.initializeItems(refundedMap, options);
        },
        error: (error) =>
          this.loadError.set(
            extractApiErrorMessage(error) || 'No se pudo cargar la devolución. Intenta de nuevo.',
          ),
      });
  }

  /** Al releer (alguien más decidió) se conserva lo elegido que todavía cabe. */
  private initializeItems(refundedMap: Map<number, number>, options: ReturnOptions): void {
    const order = this.order();
    if (!order?.order_items) return;
    this.returnVersion = options.version;
    this.hasPendingReplacement.set(options.lines.some((line) => line.pending_replacement > 0));

    // Bodega sugerida: la predeterminada de la tienda. El servidor tiene el mismo respaldo.
    const defaultLocationId = this.resolveDefaultLocationFromState();
    const previous = new Map(this.refundItems().map((item) => [item.orderItem.id, item]));
    const items: ReturnItemState[] = [];
    for (const oi of order.order_items) {
      const limits = options.lines.find((line) => line.order_item_id === oi.id);
      if (!limits || limits.available <= 0) continue;
      const isPreparedDish = oi.products?.product_type === 'prepared';
      const fresh: ReturnItemState = {
        orderItem: oi,
        selected: false,
        quantity: limits.available,
        maxQuantity: limits.available,
        alreadyRefunded: refundedMap.get(oi.id) || 0,
        decision: null,
        inventoryAction: null,
        locationId: defaultLocationId,
        limits,
        isOutOfStock: false,
        replaceLater: false,
        returnedSerialIds: [],
        replacementSerialIds: [],
        isPreparedDish,
        isFiredDish: isPreparedDish && oi.inventory_consumed_at_fire === true,
        dishReason: '',
      };
      const kept = previous.get(oi.id);
      items.push(
        kept
          ? {
              ...kept,
              limits,
              maxQuantity: limits.available,
              quantity: Math.min(kept.quantity, limits.available),
              alreadyRefunded: fresh.alreadyRefunded,
              returnedSerialIds: [],
              replacementSerialIds: [],
            }
          : fresh,
      );
    }
    this.refundItems.set(items);
    this.itemsLoaded.set(true);
  }

  // REFUND OVERHAUL — picks the canonical default location from the
  // already-loaded `locations` signal. prefers `is_default=true`; falls
  // back to the first entry. Returns null until loadLocations() resolves.
  private resolveDefaultLocationFromState(): number | null {
    const all = this.locations();
    if (all.length === 0) return null;
    const flagged = all.find((l) => l.is_default);
    if (flagged) return flagged.id;
    return all[0].id;
  }

  // REFUND OVERHAUL — EFFECTIVE per-unit price the customer paid
  // (total_price / quantity). For a presentation SKU with unit_price=5000
  // but total_price=5 and quantity=1, this returns 5 (the actual per-unit
  // amount), not 5000 (the per-presentation list price). Used in the
  // step 1 list display so the merchant sees what they actually paid
  // per unit, not the misleading list price.
  effectiveUnitPrice(item: ReturnItemState): number {
    const total = Number(item.orderItem.total_price || 0);
    const qty = Number(item.orderItem.quantity || 1);
    if (qty <= 0) return Number(item.orderItem.unit_price || 0);
    return total / qty;
  }

  private loadLocations(): void {
    this.inventoryService
      .getLocations({ is_active: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const data = res.data || res;
          // Map preserves `is_default` from the backend so the
          // default-warehouse picker in initializeItems can find it.
          this.locations.set(
            (Array.isArray(data) ? data : []).map((l: any) => ({
              id: l.id,
              name: l.name,
              code: l.code,
              is_default: !!l.is_default,
            })),
          );
          // REFUND OVERHAUL — loadLocations() and loadRefundedQuantities()
          // fire in parallel; if items were seeded before the default
          // location was known, backfill the locationId now. No-op if
          // the items already carry a non-null locationId.
          this.backfillDefaultLocationOnItems();
        },
      });
  }

  // REFUND OVERHAUL — if the items already exist but carry locationId=null
  // (because initializeItems() ran before loadLocations() resolved), patch
  // them with the default. Keeps the modal consistent with the backend's
  // own fallback (RefundFlowService.resolveDefaultLocation).
  private backfillDefaultLocationOnItems(): void {
    const defaultId = this.resolveDefaultLocationFromState();
    if (!defaultId) return;
    const items = this.refundItems();
    if (items.length === 0) return;
    if (items.every((i) => i.locationId !== null)) return;
    this.refundItems.set(
      items.map((i) =>
        i.locationId === null ? { ...i, locationId: defaultId } : i,
      ),
    );
  }

  // REFUND OVERHAUL — fetch the methods + bank_accounts the store can
  // actually execute. Replaces the hardcoded `refundMethods` array so
  // the dropdown never offers options that the backend would reject.
  private loadAvailableMethods(): void {
    const orderId = this.order()?.id;
    if (!orderId) return;
    this.ordersService
      .getAvailableRefundMethods(orderId.toString())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => {
          this.availableMethods.set(data?.methods ?? []);
          this.bankAccounts.set(data?.bank_accounts ?? []);
          // If the previously selected method is now unavailable, fall back
          // to the first available one so the modal never shows a stuck
          // selection.
          const stillOk = this.availableMethods().some(
            (m) => m.value === this.refundMethod() && m.available,
          );
          if (!stillOk) {
            const usable = this.availableMethods().filter((m) => m.available);
            const firstAvailable =
              usable.find((m) => m.value !== 'store_credit') ?? usable[0];
            if (firstAvailable) this.refundMethod.set(firstAvailable.value);
          }
        },
        error: (err) => {
          // Soft-fail: keep the hardcoded fallback in the dropdown so the
          // operator can still attempt the modal. The submit will surface
          // the real backend error. `store_credit` (billetera) requiere
          // un cliente asociado a la orden para recibir el saldo a favor;
          // si la orden es anónima (customer_id null), deshabilitamos la
          // opción con la razón correspondiente.
          const customerId = this.order()?.customer_id;
          // QUI-1287: el servidor rechaza «Pago original» con un abono en línea.
          const onlineBlocked = hasApprovedOnlineAbono(this.order()?.payments);
          if (onlineBlocked && this.refundMethod() === 'original_payment') {
            this.refundMethod.set('cash');
          }
          this.availableMethods.set([
            {
              value: 'original_payment',
              label: 'Pago original',
              icon: 'rotate-ccw',
              available: !onlineBlocked,
              reason_unavailable: onlineBlocked
                ? 'La venta tiene un pago en línea que no se puede devolver por aquí. Elige efectivo, transferencia o billetera.'
                : undefined,
            },
            { value: 'cash', label: 'Efectivo', icon: 'banknote', available: true },
            { value: 'bank_transfer', label: 'Transferencia', icon: 'landmark', available: true },
            {
              value: 'store_credit',
              label: 'Billetera',
              icon: 'wallet',
              available: !!customerId,
              reason_unavailable: !customerId
                ? 'La orden no tiene un cliente asociado para recibir el saldo a favor'
                : undefined,
            },
          ]);
        },
      });
  }

  toggleItem(orderItemId: number): void {
    this.refundItems.update((items) =>
      items.map((i) =>
        i.orderItem.id === orderItemId ? { ...i, selected: !i.selected } : i,
      ),
    );
  }

  toggleSelectAll(): void {
    const shouldSelect = !this.allSelected();
    this.refundItems.update((items) =>
      items.map((i) => ({ ...i, selected: shouldSelect })),
    );
  }

  incrementQuantity(orderItemId: number): void {
    this.refundItems.update((items) =>
      items.map((i) =>
        i.orderItem.id === orderItemId && i.quantity < i.maxQuantity
          ? this.withQuantity(i, i.quantity + 1)
          : i,
      ),
    );
  }

  decrementQuantity(orderItemId: number): void {
    this.refundItems.update((items) =>
      items.map((i) =>
        i.orderItem.id === orderItemId && i.quantity > 1
          ? this.withQuantity(i, i.quantity - 1)
          : i,
      ),
    );
  }

  /** Con otra cantidad, los seriales elegidos y «cuando llegue» ya no sirven. */
  private withQuantity(item: ReturnItemState, quantity: number): ReturnItemState {
    return {
      ...item, quantity, isOutOfStock: false, replaceLater: false,
      ...(item.lostUnits ? { lostUnits: 0, inventoryAction: null } : {}),
      returnedSerialIds: [], replacementSerialIds: [],
    };
  }

  /** `id` nulo: para todos los productos elegidos. */
  changeItems({ id, patch }: ReturnItemChange): void {
    this.submitError.set(null);
    this.refundItems.update((items) =>
      items.map((item) =>
        (id === null ? item.selected : item.orderItem.id === id) ? { ...item, ...patch } : item,
      ),
    );
  }

  /** Entre todo y una parte cambia lo que puede pasar con el producto: se vuelve a preguntar. */
  setPart(isPart: boolean | null): void {
    const was = this.isPart() === true;
    this.isPart.set(isPart);
    if (was === (isPart === true)) return;
    this.refundItems.update((items) =>
      items.map((item) =>
        item.selected && (!item.limits.is_delivered || blockedAction({ ...item, isPart: true }, 'restock'))
          ? { ...item, inventoryAction: null, returnedSerialIds: [] }
          : { ...item, returnedSerialIds: [] },
      ),
    );
  }

  /** Una decisión para todo empieza sin marcar: no se adivina cuál de todas vale. */
  setPerProduct(isPerProduct: boolean): void {
    this.isPerProduct.set(isPerProduct);
    this.setPart(null);
    if (!isPerProduct) this.clearSharedIfMixed();
  }

  private clearSharedIfMixed(): void {
    const selected = this.selectedItems();
    const [first] = selected;
    const is_same = selected.every(
      (item) =>
        item.decision === first.decision &&
        item.inventoryAction === first.inventoryAction &&
        item.locationId === first.locationId,
    );
    if (is_same) return;
    this.changeItems({
      id: null,
      patch: {
        decision: null, inventoryAction: null, replaceLater: false,
        locationId: this.resolveDefaultLocationFromState(),
        returnedSerialIds: [], replacementSerialIds: [],
      },
    });
  }

  toggleShipping(): void {
    this.includeShipping.update((v) => !v);
    // Re-fetch preview with updated shipping flag. Es seguro aun con «Otro
    // valor» inválido: la cotización omite ese valor (ver `buildPreviewDto`).
    this.loadPreview();
  }

  selectRefundMethod(method: RefundMethod): void {
    const previous = this.refundMethod();
    this.refundMethod.set(method);
    this.selectedBankAccountId.set(null);
    this.voidedPaymentConfirmed.set(false);
    // QUI-1359 — la devolución total por Wompi vale lo pagado; por otro medio, lo que
    // suman las líneas. Pueden diferir en centavos: se cotiza otra vez.
    if (
      this.preview()?.returns_whole_payment &&
      (previous === 'original_payment') !== (method === 'original_payment')
    ) {
      this.clearPreviewDebounce();
      this.loadPreview();
    }
  }

  selectTipMode(mode: RefundTipMode): void {
    this.tipMode.set(mode);
    this.submitError.set(null);
    this.clearPreviewDebounce();
    if (mode === 'full' || mode === 'none') {
      this.loadPreview();
    } else if (this.customTipValidation().value !== null) {
      this.loadPreview();
    }
  }

  onCustomTipChange(raw: string): void {
    this.customTipRaw.set(raw);
    this.submitError.set(null);
    this.clearPreviewDebounce();
    if (this.tipMode() === 'amount' && this.customTipValidation().value !== null) {
      this.previewDebounceTimer = setTimeout(() => {
        this.previewDebounceTimer = null;
        if (this.tipMode() === 'amount' && this.customTipValidation().value !== null) {
          this.loadPreview();
        }
      }, 300);
    }
  }

  private clearPreviewDebounce(): void {
    if (this.previewDebounceTimer !== null) {
      clearTimeout(this.previewDebounceTimer);
      this.previewDebounceTimer = null;
    }
  }

  nextStep(): void {
    if (this.currentStep() === 0 && this.isTipOnlyRefund()) {
      // QUI-1300 — sin productos no hay inventario que decidir: va directo al
      // resumen. «No devolver propina» no aplica a un reembolso solo de propina.
      if (this.tipMode() === 'none') this.tipMode.set('full');
      this.currentStep.set(2);
      this.loadPreview();
      return;
    }
    if (this.currentStep() === 0 && !this.isPerProduct()) this.clearSharedIfMixed();
    if (this.currentStep() === 1) {
      if (this.isPartialMoney()) this.partial.loadOptions();
      else if (this.movesMoney()) this.loadPreview();
    }
    this.currentStep.update((s) => Math.min(s + 1, 2));
  }

  prevStep(): void {
    this.submitError.set(null);
    if (this.currentStep() === 2 && this.isTipOnlyRefund()) {
      this.currentStep.set(0);
      return;
    }
    this.currentStep.update((s) => Math.max(s - 1, 0));
  }

  /** Lo respondido, si todavía cabe en la cantidad que se reembolsa. */
  routeReturnOf(item: RefundItemCalculation): number | null {
    const answer = this.routeReturns()[item.order_item_id];
    const range = item.route_return;
    return range && answer !== undefined && answer >= range.min && answer <= range.max
      ? answer
      : null;
  }

  routeReturnOptions(item: RefundItemCalculation): Array<{ value: number; label: string }> {
    const { min, max } = item.route_return ?? { min: 0, max: -1 };
    return Array.from({ length: max - min + 1 }, (_, i) => ({
      value: min + i,
      label: item.quantity === 1 ? (min + i === 1 ? 'Sí' : 'No') : `${min + i}`,
    }));
  }

  setRouteReturn(orderItemId: number, value: string): void {
    this.routeReturns.update((all) => {
      const { [orderItemId]: _previous, ...rest } = all;
      return value === '' ? rest : { ...rest, [orderItemId]: Number(value) };
    });
    // QUI-1383 — a crédito, la nota pudo bajar la deuda de las que volvieron con
    // la ruta: la respuesta cambia cuánto dinero sale.
    if (this.order()?.payment_form === '2') {
      this.clearPreviewDebounce();
      this.loadPreview();
    }
  }

  /** Líneas que se devuelven completas por el método elegido (con saldo a favor, van aparte). */
  private buildDto(): CreateRefundRequest {
    const selected = this.isOnlyCredit() ? this.creditLines() : this.refundLines();
    const answers = new Map(
      (this.preview()?.items ?? []).map((i) => [i.order_item_id, this.routeReturnOf(i)]),
    );
    const method = this.effectiveMethod();
    const selectedBankId = this.selectedBankAccountId();
    // El DTO acepta `bank_account_id` opcional; si el operador eligió
    // `bank_transfer` y seleccionó una cuenta, la enviamos. Sin cuenta
    // sigue siendo válido (refund a cuenta 1110 genérica). Ya no
    // condicionamos el envío por presencia de cuentas en el store.
    // `bankAccountId` queda `number | undefined` (no `null`). El DTO
    // espera `number | undefined`; mandar `null` rompería el tipado y
    // haría que el backend reciba un literal `null` que no matchea el
    // optional int.
    const bankAccountId =
      method === 'bank_transfer' ? selectedBankId ?? undefined : undefined;
    return {
      items: selected.map((item) => ({
        order_item_id: item.orderItem.id,
        quantity: item.quantity,
        ...(answers.get(item.orderItem.id) != null
          ? { route_returned_quantity: answers.get(item.orderItem.id)! }
          : {}),
        inventory_action: item.inventoryAction!,
        location_id:
          item.inventoryAction !== 'no_return'
            ? item.locationId ?? undefined
            : undefined,
        bank_account_id:
          method === 'bank_transfer' ? bankAccountId : undefined,
        // Paso 6/8 — motivo de la baja del plato. Solo se envía con
        // `write_off` (el textarea solo se muestra en ese caso; un motivo
        // tecleado antes de cambiar de acción no debe viajar). Opcional: el
        // backend usa el motivo general del reembolso como fallback.
        reason:
          item.inventoryAction === 'write_off'
            ? item.dishReason.trim() || undefined
            : undefined,
      })),
      include_shipping: this.includeShipping(),
      // QUI-1300 — sólo viaja si la orden tiene propina.
      ...(this.hasTip() ? this.buildTipFields() : {}),
      refund_method: method,
      reason: this.reason().trim(),
      ...(this.voidedPaymentWarning() && this.voidedPaymentConfirmed()
        ? { confirm_voided_payment: true }
        : {}),
      ...this.interestAnswers(),
      notes: this.notes.trim() || undefined,
      bank_account_id: bankAccountId,
    };
  }

  /** La decisión completa. Una sola petición: queda todo o nada. */
  private buildDecision(): CreateReturnDecisionRequest {
    const refund = this.movesMoney() ? this.buildDto() : null;
    const answers = new Map([
      ...(refund?.items ?? []).map((i) => [i.order_item_id, i.route_returned_quantity] as const),
      ...this.creditRouteItems().map((i) => [i.order_item_id, this.routeReturnOf(i) ?? undefined] as const),
    ]);
    const part = this.isPartialMoney();
    return {
      request_key: this.requestKey,
      expected_version: this.returnVersion,
      reason: this.reason().trim(),
      notes: this.notes.trim() || undefined,
      lines: this.selectedItems().map((item) => {
        const action = item.inventoryAction!;
        const decision: ReturnDecision = part ? 'partial_refund' : item.decision!;
        const is_money = decision === 'refund' || decision === 'store_credit';
        return {
          order_item_id: item.orderItem.id,
          quantity: item.quantity,
          decision,
          inventory_action: action,
          location_id: action === 'no_return' ? undefined : (item.locationId ?? undefined),
          route_returned_quantity: answers.get(item.orderItem.id),
          reason:
            is_money && action === 'write_off' ? item.dishReason.trim() || undefined : undefined,
          returned_serial_ids: asksReturnedSerials(item) ? item.returnedSerialIds : undefined,
          replacement_serial_ids:
            asksReplacementSerials(item) && !item.replaceLater
              ? item.replacementSerialIds
              : undefined,
          replace_later: decision === 'replace' && item.replaceLater ? true : undefined,
        };
      }),
      ...(refund
        ? {
            money: {
              refund_method:
                refund.refund_method === 'store_credit' ? undefined : refund.refund_method,
              include_shipping: refund.include_shipping,
              tip_mode: refund.tip_mode,
              tip_amount: refund.tip_amount,
              confirm_voided_payment: refund.confirm_voided_payment,
              bank_account_id: refund.bank_account_id,
              ...(this.interest() ? this.interestDecision() : {}),
            },
          }
        : {}),
      ...(part ? { partial: this.partial.value() } : {}),
    };
  }

  private interestDecision(): Partial<NonNullable<CreateReturnDecisionRequest['money']>> {
    return {
      ...this.interestAnswers(),
      ...(this.isOnlyCredit()
        ? { credit_interest_seen: this.seenIn(this.preview()) }
        : {
            interest_seen: this.seenIn(this.preview()),
            credit_interest_seen: this.seenIn(this.creditPreview()),
          }),
    };
  }

  /** Montos que vio la persona: si cambian antes de confirmar, el servidor lo dice. */
  private seenIn(quote: RefundCalculationResult | null): InterestSeen | undefined {
    return quote?.interest && { owed: quote.interest.owed, paid: quote.interest.paid };
  }

  private buildTipFields(): Pick<
    CreateRefundRequest,
    'tip_mode' | 'tip_amount' | 'include_tip'
  > {
    if (this.preview() != null && this.tipPending() <= 0) {
      return { tip_mode: 'none', include_tip: false };
    }
    const mode = this.tipMode();
    if (mode === 'full') {
      return { tip_mode: 'full', include_tip: true };
    }
    if (mode === 'none') {
      return { tip_mode: 'none', include_tip: false };
    }
    const parsed = this.customTipValidation().value;
    return {
      tip_mode: 'amount',
      ...(parsed !== null ? { tip_amount: parsed } : {}),
      include_tip: true,
    };
  }

  /**
   * QUI-1300 — DTO de la cotización. Con «Otro valor» todavía vacío o
   * inválido se cotiza sin propina: el servidor rechazaría la petición y el
   * error ocultaría las opciones de propina. Los topes (`tip_pending`,
   * `tip_refundable`) llegan igual y la validación en vivo explica el error.
   */
  private buildPreviewDto(): CreateRefundRequest {
    const dto = this.buildDto();
    if (dto.tip_mode === 'amount' && dto.tip_amount === undefined) {
      return { ...dto, tip_mode: 'none', include_tip: false };
    }
    return dto;
  }

  loadPreview(): void {
    const orderId = this.order()?.id;
    if (!orderId) return;

    this.isLoadingPreview.set(true);
    // REFUND OVERHAUL — clear any prior error before retrying so the
    // Reintentar button shows a fresh attempt instead of stale text.
    this.previewError.set(null);
    this.quotedReturn.set(this.interestQuote());
    this.requestPreview(orderId.toString(), this.buildPreviewDto(), true);
    this.loadCreditPreview(orderId.toString());
  }

  /** Lo que queda a favor cuando otros productos se devuelven en dinero. */
  private loadCreditPreview(orderId: string): void {
    const interestAnswers = this.interestAnswers();
    this.creditRequest?.unsubscribe();
    this.creditPreview.set(null);
    if (!this.hasBothMoney()) return;
    this.creditRequest = this.ordersService
      .previewRefund(orderId, {
        items: this.creditLines().map((item) => ({
          order_item_id: item.orderItem.id,
          quantity: item.quantity,
          route_returned_quantity: this.routeReturns()[item.orderItem.id],
          inventory_action: item.inventoryAction!,
          location_id:
            item.inventoryAction === 'no_return' ? undefined : (item.locationId ?? undefined),
        })),
        include_shipping: this.includeShipping(),
        ...(this.hasTip() ? { tip_mode: 'none' as const, include_tip: false } : {}),
        refund_method: 'store_credit',
        reason: this.reason().trim(),
        ...(this.interestQuote() !== null
          ? {
              ...interestAnswers,
              // El dinero sale primero: esos productos ya se llevan sus intereses.
              refunded_before: this.refundLines().map((item) => ({
                order_item_id: item.orderItem.id,
                quantity: item.quantity,
              })),
            }
          : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => this.creditPreview.set(result),
        error: (error) =>
          this.previewError.set(
            extractApiErrorMessage(error) || 'No se pudo calcular el saldo a favor.',
          ),
      });
  }

  private requestPreview(
    orderId: string,
    dto: CreateRefundRequest,
    allowTipFallback: boolean,
  ): void {
    this.previewRequest?.unsubscribe();
    this.previewRequest = this.ordersService
      .previewRefund(orderId, dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.preview.set(result);
          this.isLoadingPreview.set(false);
        },
        error: (err) => {
          // QUI-1300 — el valor escrito puede dejar de caber tras otro cambio
          // (p. ej. incluir el envío baja el saldo pagado disponible). Se
          // cotiza una vez sin propina para que el formulario siga visible y
          // el campo «Otro valor» muestre el nuevo tope.
          if (
            allowTipFallback &&
            dto.tip_mode === 'amount' &&
            err?.errorCode === 'REF_VALIDATE_001'
          ) {
            this.requestPreview(
              orderId,
              { ...dto, tip_mode: 'none', include_tip: false, tip_amount: undefined },
              false,
            );
            return;
          }
          // REFUND OVERHAUL — capture the backend error so step 3 can
          // render it instead of a blank body. Previously the error was
          // swallowed silently and the operator saw an empty modal.
          this.previewError.set(
            extractApiErrorMessage(err) ||
              'No se pudo calcular el resumen del reembolso. Intenta de nuevo.',
          );
          this.isLoadingPreview.set(false);
        },
      });
  }

  submitRefund(): void {
    const orderId = this.order()?.id;
    if (!orderId || !this.canSubmit()) return;

    // Evita una cotización redundante si se confirma dentro del debounce.
    this.clearPreviewDebounce();
    this.isProcessing.set(true);
    this.submitError.set(null);
    if (this.isTipOnlyRefund()) {
      this.ordersService
        .createRefund(orderId.toString(), this.buildDto())
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (refund) => this.finish(this.stateOf(refund ? [refund] : [])),
          error: (error) => this.onSubmitError(error),
        });
      return;
    }
    this.ordersService
      .decideReturn(orderId.toString(), this.buildDecision())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          if (result.is_repeated) this.finish(undefined, undefined, this.recordedText(result));
          else if (result.money_error) this.finish(undefined, result.money_error);
          else this.finish(result.refunds.length > 0 ? this.stateOf(result.refunds) : 'settled');
        },
        error: (error) => this.onSubmitError(error),
      });
  }

  private stateOf(
    refunds: Pick<ReturnDecisionResult['refunds'][number], 'state' | 'gateway_response'>[],
  ): string | undefined {
    if (refunds.some((row) => row.state === 'completed' && row.gateway_response?.stock_pending)) {
      return 'stock_pending';
    }
    return (refunds.find((row) => row.state === 'processing') ?? refunds[0])?.state;
  }

  /** «1 × Camiseta: Se repuso. Dinero: $400». */
  private recordedText({ decisions, refunds, money_error }: ReturnDecisionResult): string {
    const cash = refunds
      .filter((row) => row.state === 'completed')
      .reduce((sum, row) => sum + Number(row.amount), 0);
    return [
      ...decisions.map(
        (row) => `${row.quantity} × ${row.order_items.product_name}: ${returnDecisionLabel(row)}.`,
      ),
      cash > 0 ? `Dinero: ${this.currency.format(cash)}.` : '',
      money_error ?? '',
    ].filter(Boolean).join(' ');
  }

  private finish(state: string | undefined, money_error?: string, recorded?: string): void {
    this.isProcessing.set(false);
    this.submitFailed = false;
    if (recorded) this.alreadyRecorded.emit(recorded);
    else if (money_error) this.moneyFailed.emit(money_error);
    else this.refundSubmitted.emit(state);
    this.onModalClosed();
  }

  private onSubmitError(err: { errorCode?: string | null; details?: unknown }): void {
    this.isProcessing.set(false);
    this.submitError.set(
      extractApiErrorMessage(err) || 'No se pudo registrar la devolución. Intenta de nuevo.',
    );
    this.submitFailed = true;
    // El aviso de Wompi llegó después del resumen: se vuelve a cotizar para
    // mostrar la confirmación.
    if (err?.errorCode === 'REFUND_PAYMENT_VOIDED_001') this.loadPreview();
    if (this.isTipOnlyRefund()) return;
    if (err?.errorCode?.startsWith('REFUND_INTEREST_')) {
      // Un abono o una devolución cambió los intereses: se pregunta otra vez.
      this.interestOwed.set(null);
      this.interestPaid.set(null);
      this.quotedReturn.set(null);
      this.currentStep.set(1);
    } else if (err?.errorCode === 'RET_DECISION_STOCK_001') {
      const id = (err.details as { order_item_id?: number } | null)?.order_item_id;
      this.refundItems.update((items) =>
        items.map((item) => (item.orderItem.id === id ? { ...item, isOutOfStock: true } : item)),
      );
      this.currentStep.set(1);
    } else if (err?.errorCode?.startsWith('RET_DECISION_')) {
      // Alguien más decidió: se muestra lo que queda.
      this.currentStep.set(0);
      this.loadItems();
    } else if (this.isPartialMoney()) {
      this.partial.loadOptions();
    }
  }

  onModalClosed(): void {
    const orderStale = this.submitFailed;
    this.resetState();
    this.closed.emit();
    if (orderStale) this.orderStale.emit();
    this.isOpenChange.emit(false);
  }

  private resetState(): void {
    this.clearPreviewDebounce();
    this.previewRequest?.unsubscribe();
    this.previewRequest = null;
    this.itemsRequest?.unsubscribe();
    this.creditRequest?.unsubscribe();
    this.creditPreview.set(null);
    this.interestOwed.set(null);
    this.interestPaid.set(null);
    this.quotedReturn.set(null);
    this.loadError.set(null);
    this.returnVersion = undefined;
    this.hasPendingReplacement.set(false);
    this.requestKey = crypto.randomUUID();
    this.isPerProduct.set(false);
    this.isPart.set(null);
    this.partial.reset();
    this.routeReturns.set({});
    this.voidedPaymentConfirmed.set(false);
    this.currentStep.set(0);
    this.refundItems.set([]);
    this.itemsLoaded.set(false);
    this.reason.set('');
    this.notes = '';
    this.includeShipping.set(false);
    this.tipMode.set('full');
    this.customTipRaw.set('');
    this.ledgerTipPending.set(0);
    this.submitError.set(null);
    this.submitFailed = false;
    this.refundMethod.set('original_payment');
    this.preview.set(null);
    this.previewError.set(null);
    this.isLoadingPreview.set(false);
    this.isProcessing.set(false);
    this.availableMethods.set([]);
    this.bankAccounts.set([]);
    this.selectedBankAccountId.set(null);
  }

}
