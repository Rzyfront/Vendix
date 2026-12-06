import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { NgClass } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ModalComponent } from '../../../../../../shared/components';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { SelectorComponent, SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { StepsLineComponent, StepsLineItem } from '../../../../../../shared/components/steps-line/steps-line.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import {
  Order,
  OrderItem,
  InventoryAction,
  RefundMethod,
  RefundItemRequest,
  CreateRefundRequest,
  RefundCalculationResult,
} from '../../interfaces/order.interface';
import { StoreOrdersService } from '../../services/store-orders.service';
import { InventoryService } from '../../../inventory/services/inventory.service';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

interface RefundItemState {
  orderItem: OrderItem;
  selected: boolean;
  quantity: number;
  maxQuantity: number;
  alreadyRefunded: number;
  inventoryAction: InventoryAction;
  locationId: number | null;
  // CP-REFUND-FLOW-REDESIGN paso 6/8 — disposición de plato guiada por
  // estado. `isFiredDish` (ya disparado a cocina) admite las 3 acciones:
  // `restock` revierte las hojas BOM del disparo a stock, `write_off` las
  // registra como merma (con motivo) y `no_return` deja el consumo como
  // costo de venta. `isPreparedDish` no disparado admite `restock` con
  // reversa BOM. `dishReason` solo viaja cuando la acción es `write_off`.
  isPreparedDish: boolean;
  isFiredDish: boolean;
  dishReason: string;
}

@Component({
  selector: 'app-order-refund-modal',
  standalone: true,
  imports: [
    NgClass,
    FormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    SelectorComponent,
    StepsLineComponent,
    TextareaComponent,
    CurrencyPipe,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (closed)="onModalClosed()"
      title="Procesar Reembolso"
      size="lg"
    >
      <!-- Steps Line -->
      <div class="px-4 pt-3 pb-1 border-b border-border bg-[var(--color-surface)]">
        <app-steps-line
          [steps]="steps"
          [currentStep]="currentStep()"
          size="sm"
        />
      </div>

      <!-- Step Content -->
      <div class="p-4 space-y-4 max-h-[60vh] overflow-y-auto">

        <!-- ═══ STEP 1: Select Items ═══ -->
        @if (currentStep() === 0) {
          <!-- Select All -->
          @if (refundItems().length > 0) {
            <div class="flex items-center justify-between">
              <h4 class="text-sm font-bold text-gray-900">Seleccionar items a reembolsar</h4>
              <button
                (click)="toggleSelectAll()"
                class="text-xs font-semibold text-primary hover:text-primary-700 transition-colors"
              >
                {{ allSelected() ? 'Deseleccionar Todo' : 'Seleccionar Todo' }}
              </button>
            </div>
          }

          <!-- Items List -->
          <div class="space-y-2">
            @for (item of refundItems(); track item.orderItem.id) {
              <div
                class="p-3 rounded-xl border transition-all cursor-pointer"
                [ngClass]="{
                  'border-primary bg-primary/5 ring-1 ring-primary/20': item.selected,
                  'border-border bg-[var(--color-surface)] hover:border-gray-300': !item.selected
                }"
                (click)="toggleItem(item.orderItem.id)"
              >
                <div class="flex items-center gap-3">
                  <!-- Checkbox -->
                  <div
                    class="w-5 h-5 rounded-md border-2 flex items-center justify-center flex-shrink-0 transition-all"
                    [ngClass]="{
                      'border-primary bg-primary': item.selected,
                      'border-gray-300': !item.selected
                    }"
                  >
                    @if (item.selected) {
                      <svg class="w-3 h-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="3">
                        <polyline points="20 6 9 17 4 12"></polyline>
                      </svg>
                    }
                  </div>

                  <!-- Product Image -->
                  <div class="w-10 h-10 bg-surface rounded-lg flex-shrink-0 flex items-center justify-center border border-border overflow-hidden">
                    @if (item.orderItem.products?.image_url) {
                      <img [src]="item.orderItem.products!.image_url" class="w-full h-full object-cover" />
                    } @else {
                      <app-icon name="image" size="16" class="text-gray-300"></app-icon>
                    }
                  </div>

                  <!-- Product Info -->
                  <div class="flex-1 min-w-0">
                    <p class="text-sm font-semibold text-gray-900 truncate">{{ item.orderItem.product_name }}</p>
                    <p class="text-[10px] text-gray-400 font-mono">SKU: {{ item.orderItem.variant_sku || 'N/A' }}</p>
                    @if (item.alreadyRefunded > 0) {
                      <p class="text-[10px] text-orange-600 font-medium mt-0.5">
                        {{ item.alreadyRefunded }} ya reembolsado(s)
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
                    <p class="text-sm font-bold text-gray-900">
                      {{ effectiveUnitPrice(item) | currency }}
                    </p>
                    <p class="text-[10px] text-gray-500">x{{ item.orderItem.quantity }} original</p>
                  </div>
                </div>

                <!-- Quantity selector (shown when selected) -->
                @if (item.selected) {
                  <div class="mt-3 pt-3 border-t border-border/50 flex items-center justify-between" (click)="$event.stopPropagation()">
                    <span class="text-xs font-medium text-gray-600">Cantidad a reembolsar:</span>
                    <div class="flex items-center gap-2">
                      <button
                        (click)="decrementQuantity(item.orderItem.id)"
                        class="w-7 h-7 rounded-lg border border-border flex items-center justify-center hover:bg-gray-100 transition-colors"
                        [disabled]="item.quantity <= 1"
                      >
                        <app-icon name="minus" size="14"></app-icon>
                      </button>
                      <span class="w-8 text-center font-bold text-sm">{{ item.quantity }}</span>
                      <button
                        (click)="incrementQuantity(item.orderItem.id)"
                        class="w-7 h-7 rounded-lg border border-border flex items-center justify-center hover:bg-gray-100 transition-colors"
                        [disabled]="item.quantity >= item.maxQuantity"
                      >
                        <app-icon name="plus" size="14"></app-icon>
                      </button>
                      <span class="text-[10px] text-gray-400 ml-1">/ {{ item.maxQuantity }}</span>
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
          @if (itemsLoaded() && refundItems().length === 0) {
            <div
              class="p-4 rounded-xl border border-border bg-[var(--color-surface)] flex items-start gap-3"
              role="status"
            >
              <app-icon name="info" size="18" class="text-gray-400 mt-0.5 flex-shrink-0"></app-icon>
              <div>
                <p class="text-sm font-semibold text-gray-900">Sin saldo reembolsable</p>
                <p class="text-xs text-gray-500 mt-1">
                  Todas las líneas de esta orden ya fueron reembolsadas o
                  canceladas. Cierra este diálogo para volver al detalle.
                </p>
              </div>
            </div>
          }

          <!-- Reason -->
          @if (refundItems().length > 0) {
            <app-textarea
              label="Razon del reembolso"
              [required]="true"
              [ngModel]="reason()"
              (ngModelChange)="reason.set($event)"
              [rows]="2"
              placeholder="Describe la razon del reembolso..."
            ></app-textarea>
          }
        }

        <!-- ═══ STEP 2: Inventory Actions ═══ -->
        @if (currentStep() === 1) {
          <h4 class="text-sm font-bold text-gray-900">Acción de inventario por item</h4>
          <p class="text-xs text-gray-500 -mt-2">Define que hacer con el producto devuelto.</p>

          <div class="space-y-3">
            @for (item of selectedItems(); track item.orderItem.id) {
              <div class="p-3 rounded-xl border border-border bg-[var(--color-surface)]">
                <div class="flex items-center gap-2 mb-3">
                  <div class="w-8 h-8 bg-surface rounded-lg flex-shrink-0 flex items-center justify-center border border-border overflow-hidden">
                    @if (item.orderItem.products?.image_url) {
                      <img [src]="item.orderItem.products!.image_url" class="w-full h-full object-cover" />
                    } @else {
                      <app-icon name="image" size="14" class="text-gray-300"></app-icon>
                    }
                  </div>
                  <div class="min-w-0 flex-1">
                    <p class="text-sm font-semibold text-gray-900 truncate">{{ item.orderItem.product_name }}</p>
                    <p class="text-[10px] text-gray-500">{{ item.quantity }} unidad(es)</p>
                  </div>
                </div>

                <!-- Paso 6/8 — disposición de plato guiada por estado. -->
                @if (item.isFiredDish) {
                  <div class="mb-2 p-2 rounded-lg bg-amber-50 border border-amber-200 flex items-start gap-2">
                    <app-icon name="flame" size="14" class="text-amber-600 mt-0.5 flex-shrink-0"></app-icon>
                    <p class="text-[11px] text-amber-800">
                      Plato ya disparado a cocina. <strong>Reabastecer</strong> devuelve
                      los insumos de la receta a stock; <strong>Dar de baja</strong> los
                      registra como merma; <strong>No devolver</strong> deja el consumo
                      como costo de venta.
                    </p>
                  </div>
                } @else if (item.isPreparedDish) {
                  <div class="mb-2 p-2 rounded-lg bg-blue-50 border border-blue-200 flex items-start gap-2">
                    <app-icon name="info" size="14" class="text-blue-600 mt-0.5 flex-shrink-0"></app-icon>
                    <p class="text-[11px] text-blue-800">
                      Plato no disparado: <strong>Reabastecer</strong> revierte
                      la receta (BOM) a stock.
                    </p>
                  </div>
                }

                <!-- Action buttons -->
                <div class="grid grid-cols-3 gap-1.5">
                  <button
                    (click)="setInventoryAction(item.orderItem.id, 'restock')"
                    class="p-2 rounded-lg border text-center transition-all text-xs font-medium"
                    [ngClass]="{
                      'border-green-400 bg-green-50 text-green-700 ring-1 ring-green-200': item.inventoryAction === 'restock',
                      'border-border hover:bg-gray-50 text-gray-600': item.inventoryAction !== 'restock'
                    }"
                  >
                    <app-icon name="package-check" size="16" class="block mx-auto mb-1"></app-icon>
                    Reabastecer
                  </button>
                  <button
                    (click)="setInventoryAction(item.orderItem.id, 'write_off')"
                    class="p-2 rounded-lg border text-center transition-all text-xs font-medium"
                    [ngClass]="{
                      'border-red-400 bg-red-50 text-red-700 ring-1 ring-red-200': item.inventoryAction === 'write_off',
                      'border-border hover:bg-gray-50 text-gray-600': item.inventoryAction !== 'write_off'
                    }"
                  >
                    <app-icon name="trash-2" size="16" class="block mx-auto mb-1"></app-icon>
                    Dar de baja
                  </button>
                  <button
                    (click)="setInventoryAction(item.orderItem.id, 'no_return')"
                    class="p-2 rounded-lg border text-center transition-all text-xs font-medium"
                    [ngClass]="{
                      'border-gray-400 bg-gray-50 text-gray-700 ring-1 ring-gray-200': item.inventoryAction === 'no_return',
                      'border-border hover:bg-gray-50 text-gray-600': item.inventoryAction !== 'no_return'
                    }"
                  >
                    <app-icon name="x" size="16" class="block mx-auto mb-1"></app-icon>
                    No devolver
                  </button>
                </div>

                @if (item.isPreparedDish && item.inventoryAction === 'write_off') {
                  <div class="mt-2">
                    <app-textarea
                      label="Motivo de la baja"
                      [ngModel]="item.dishReason"
                      (ngModelChange)="setDishReason(item.orderItem.id, $event)"
                      [rows]="1"
                      placeholder="Opcional — si se deja vacío se usa el motivo del reembolso"
                    ></app-textarea>
                  </div>
                }

                <!-- Location selector for restock/write_off -->
                @if (item.inventoryAction === 'restock' || item.inventoryAction === 'write_off') {
                  <div class="mt-2">
                    <app-selector
                      label="Ubicacion destino"
                      placeholder="Seleccionar ubicacion..."
                      size="sm"
                      [options]="locationOptions()"
                      [ngModel]="item.locationId"
                      (ngModelChange)="setLocationId(item.orderItem.id, $event)"
                    ></app-selector>
                  </div>
                }
              </div>
            }
          </div>
        }

        <!-- ═══ STEP 3: Review & Confirm ═══ -->
        @if (currentStep() === 2) {
          @if (isLoadingPreview()) {
            <div class="flex justify-center items-center py-8">
              <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
            </div>
          } @else if (previewError()) {
            @let errorMsg = previewError() ?? '';
            <div
              class="p-4 rounded-xl border border-red-200 bg-red-50 flex items-start gap-3"
              role="alert"
            >
              <app-icon name="alert-circle" size="18" class="text-red-600 mt-0.5 flex-shrink-0"></app-icon>
              <div class="flex-1 min-w-0">
                <p class="text-sm font-semibold text-red-900">No se pudo calcular el resumen</p>
                <p class="text-xs text-red-700 mt-1 break-words">{{ errorMsg }}</p>
              </div>
            </div>
            <button
              (click)="loadPreview()"
              class="w-full p-2.5 rounded-lg border border-border text-sm font-medium text-primary hover:bg-primary/5 transition-colors"
            >
              Reintentar
            </button>
          } @else if (preview()) {
            <h4 class="text-sm font-bold text-gray-900">Resumen del reembolso</h4>

            <!-- Items breakdown -->
            <div class="space-y-1.5">
              @for (item of preview()!.items; track item.order_item_id) {
                <div class="flex items-center justify-between p-2 bg-[var(--color-surface)] rounded-lg border border-border">
                  <div class="min-w-0 flex-1">
                    <p class="text-xs font-semibold text-gray-900 truncate">{{ item.product_name }}</p>
                    <p class="text-[10px] text-gray-500">{{ item.quantity }} x {{ item.unit_price | currency }}</p>
                  </div>
                  <div class="text-right flex-shrink-0">
                    <p class="text-sm font-bold text-gray-900">{{ item.refund_amount | currency }}</p>
                    @if (item.tax_amount > 0) {
                      <p class="text-[10px] text-gray-400">Imp: {{ item.tax_amount | currency }}</p>
                    }
                  </div>
                </div>
              }
            </div>

            <!-- Shipping toggle -->
            <div class="flex items-center justify-between p-3 bg-[var(--color-surface)] rounded-xl border border-border">
              <div>
                <p class="text-sm font-medium text-gray-700">Incluir envío proporcional</p>
                <p class="text-[10px] text-gray-400">Envío original: {{ order()?.shipping_cost || 0 | currency }}</p>
              </div>
              <button
                (click)="toggleShipping()"
                class="relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none"
                [ngClass]="includeShipping() ? 'bg-primary' : 'bg-gray-200'"
              >
                <span
                  class="pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out"
                  [ngClass]="includeShipping() ? 'translate-x-5' : 'translate-x-0'"
                ></span>
              </button>
            </div>

            <!-- Refund method -->
            <div>
              <label class="block text-xs font-bold text-gray-700 mb-2">Método de reembolso</label>
              <div class="grid grid-cols-2 gap-1.5">
                @for (method of refundMethods; track method.value) {
                  <button
                    (click)="refundMethod.set(method.value); selectedBankAccountId.set(null)"
                    [disabled]="!method.available"
                    class="p-2.5 rounded-lg border text-left transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                    [ngClass]="{
                      'border-primary bg-primary/5 ring-1 ring-primary/20': refundMethod() === method.value,
                      'border-border hover:bg-gray-50': refundMethod() !== method.value
                    }"
                  >
                    <app-icon [name]="method.icon" size="16" class="mb-1"
                      [ngClass]="refundMethod() === method.value ? 'text-primary' : 'text-gray-400'"></app-icon>
                    <p class="text-xs font-semibold" [ngClass]="refundMethod() === method.value ? 'text-primary' : 'text-gray-700'">{{ method.label }}</p>
                    @if (!method.available && method.reason_unavailable) {
                      <p class="text-[10px] text-gray-500 mt-0.5 leading-tight">{{ method.reason_unavailable }}</p>
                    }
                  </button>
                }
              </div>
            </div>

            @if (refundMethod() === 'bank_transfer' && bankAccounts().length > 0) {
              <div class="mt-3">
                <label class="block text-xs font-bold text-gray-700 mb-2">
                  Cuenta destino de la transferencia
                </label>
                <app-selector
                  [options]="bankAccountSelectorOptions()"
                  [(ngModel)]="selectedBankAccountIdModel"
                  (ngModelChange)="selectedBankAccountId.set($event)"
                  placeholder="Selecciona cuenta bancaria"
                ></app-selector>
              </div>
            }

            <!-- Notes -->
            <app-textarea
              label="Notas (opcional)"
              [(ngModel)]="notes"
              [rows]="2"
              placeholder="Notas internas sobre el reembolso..."
            ></app-textarea>

            <!-- Totals -->
            <div class="p-4 bg-orange-50 rounded-xl border border-orange-200 space-y-2">
              <div class="flex justify-between text-sm">
                <span class="text-orange-700">Subtotal</span>
                <span class="font-semibold text-orange-900">{{ preview()!.subtotal_refund | currency }}</span>
              </div>
              <div class="flex justify-between text-sm">
                <span class="text-orange-700">Impuestos</span>
                <span class="font-semibold text-orange-900">{{ preview()!.tax_refund | currency }}</span>
              </div>
              @if (preview()!.shipping_refund > 0) {
                <div class="flex justify-between text-sm">
                  <span class="text-orange-700">Envío</span>
                  <span class="font-semibold text-orange-900">{{ preview()!.shipping_refund | currency }}</span>
                </div>
              }
              @if (preview()!.already_refunded > 0) {
                <div class="flex justify-between text-xs pt-1 border-t border-orange-200">
                  <span class="text-orange-500">Ya reembolsado</span>
                  <span class="text-orange-500">{{ preview()!.already_refunded | currency }}</span>
                </div>
              }
              @if (withholdingReversal() > 0) {
                <!-- QUI-576 (regla A): de caja sale el neto; la retención del
                     cliente agente retenedor se reversa en libros. -->
                <div class="flex justify-between text-sm">
                  <span class="text-orange-700">Total devuelto</span>
                  <span class="font-semibold text-orange-900">{{ preview()!.total_refund | currency }}</span>
                </div>
                <div class="flex justify-between text-sm">
                  <span class="text-orange-700">Retención del cliente (se reversa)</span>
                  <span class="font-semibold text-orange-900">-{{ withholdingReversal() | currency }}</span>
                </div>
                <div class="flex justify-between pt-2 border-t border-orange-300">
                  <span class="text-base font-bold text-orange-900">A devolver al cliente</span>
                  <span class="text-xl font-black text-orange-600 font-mono tracking-tighter">
                    {{ cashRefund() | currency }}
                  </span>
                </div>
              } @else {
                <div class="flex justify-between pt-2 border-t border-orange-300">
                  <span class="text-base font-bold text-orange-900">Total Reembolso</span>
                  <span class="text-xl font-black text-orange-600 font-mono tracking-tighter">
                    {{ preview()!.total_refund | currency }}
                  </span>
                </div>
              }
              @if (preview()!.is_full_refund) {
                <div class="flex items-center gap-1.5 text-xs text-orange-700 font-medium">
                  <app-icon name="alert-circle" size="14"></app-icon>
                  Reembolso total — la orden pasara a estado "reembolsada"
                </div>
              }
            </div>
          }
        }
      </div>

      <!-- Footer -->
      <div slot="footer" class="flex items-center justify-between p-4 border-t border-border">
        <div>
          @if (currentStep() > 0) {
            <app-button variant="outline" (clicked)="prevStep()">
              <app-icon slot="icon" name="arrow-left" size="14"></app-icon>
              Atrás
            </app-button>
          }
        </div>

        <div class="flex items-center gap-2">
          <app-button variant="outline" (clicked)="onModalClosed()">Cancelar</app-button>

          @if (currentStep() < 2) {
            <app-button
              variant="primary"
              (clicked)="nextStep()"
              [disabled]="!canAdvance()"
            >
              Siguiente
              <app-icon slot="icon" name="arrow-right" size="14"></app-icon>
            </app-button>
          } @else {
            <app-button
              variant="primary"
              (clicked)="submitRefund()"
              [disabled]="isProcessing() || !preview()"
              customClasses="!bg-orange-600 hover:!bg-orange-700"
            >
              {{ isProcessing() ? 'Procesando...' : 'Procesar Reembolso' }}
            </app-button>
          }
        </div>
      </div>
    </app-modal>
  `,
})
export class OrderRefundModalComponent {
  // ── Signal Inputs ───────────────────────────────────────────
  isOpen = input<boolean>(false);
  order = input<Order | null>(null);

  // ── Signal Outputs ──────────────────────────────────────────
  isOpenChange = output<boolean>();
  closed = output<void>();
  refundSubmitted = output<void>();

  // ── Services ────────────────────────────────────────────────
  private ordersService = inject(StoreOrdersService);
  private inventoryService = inject(InventoryService);
  private destroyRef = inject(DestroyRef);

  // ── State ───────────────────────────────────────────────────
  currentStep = signal(0);
  refundItems = signal<RefundItemState[]>([]);
  // Paso 8 — true cuando el cruce con refunds ya resolvió (con o sin
  // saldo): distingue "cargando" de "sin saldo reembolsable" para el
  // estado vacío explícito del paso 1.
  itemsLoaded = signal(false);
  reason = signal('');
  notes = '';
  includeShipping = signal(false);
  refundMethod = signal<RefundMethod>('original_payment');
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
    { label: 'Items' },
    { label: 'Inventario' },
    { label: 'Confirmar' },
  ];

  // REFUND OVERHAUL — `refundMethods` is now a getter that returns from
  // the `availableMethods` signal (populated by the new endpoint). Old
  // hardcoded array is gone — see `loadAvailableMethods`.
  get refundMethods() {
    return this.availableMethods();
  }

  constructor() {
    effect(() => {
      if (this.isOpen()) {
        this.resetState();
        this.loadLocations();
        this.loadRefundedQuantities();
        this.loadAvailableMethods();
      }
    });
  }

  // ── Computed ────────────────────────────────────────────────

  readonly selectedItems = computed(() =>
    this.refundItems().filter((i) => i.selected),
  );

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
      return this.selectedItems().length > 0 && this.reason().trim().length >= 3;
    }
    if (step === 1) {
      return this.selectedItems().every((item) => {
        if (item.inventoryAction === 'restock' || item.inventoryAction === 'write_off') {
          return item.locationId !== null;
        }
        return true;
      });
    }
    return true;
  });

  // ── Methods ─────────────────────────────────────────────────

  private loadRefundedQuantities(): void {
    const order = this.order();
    if (!order?.order_items) {
      this.itemsLoaded.set(true);
      return;
    }

    const orderId = order.id?.toString();
    if (!orderId) {
      this.initializeItems(new Map());
      return;
    }

    this.ordersService
      .getOrderRefunds(orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (refunds) => {
          const refundedMap = new Map<number, number>();
          for (const refund of (Array.isArray(refunds) ? refunds : [])) {
            if (refund.state !== 'completed') continue;
            for (const ri of (refund.refund_items || [])) {
              const current = refundedMap.get(ri.order_item_id) || 0;
              refundedMap.set(ri.order_item_id, current + ri.quantity);
            }
          }
          this.initializeItems(refundedMap);
        },
        error: () => {
          this.initializeItems(new Map());
        },
      });
  }

  private initializeItems(refundedMap: Map<number, number>): void {
    const order = this.order();
    if (!order?.order_items) return;

    // REFUND OVERHAUL — pre-fill the destination warehouse with the
    // store's canonical default (the location flagged is_default, or
    // the first active warehouse). The backend ALSO has a fallback
    // (RefundFlowService.resolveDefaultLocation) so this is a UX
    // pre-selection; the source of truth is the backend.
    const defaultLocationId = this.resolveDefaultLocationFromState();

    const items: RefundItemState[] = order.order_items
      .map((oi) => {
        const alreadyRefunded = refundedMap.get(oi.id) || 0;
        const maxQuantity = oi.quantity - alreadyRefunded;
        // Reusar/reabastecer es la selección inicial también para platos
        // disparados; merma o no devolver requieren elección del usuario.
        const isPreparedDish = oi.products?.product_type === 'prepared';
        const isFiredDish = isPreparedDish && oi.inventory_consumed_at_fire === true;
        return {
          orderItem: oi,
          selected: false,
          quantity: Math.max(maxQuantity, 1),
          maxQuantity,
          alreadyRefunded,
          inventoryAction: 'restock' as InventoryAction,
          locationId: defaultLocationId,
          isPreparedDish,
          isFiredDish,
          dishReason: '',
        };
      })
      .filter((item) => item.maxQuantity > 0);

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
  effectiveUnitPrice(item: RefundItemState): number {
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
            const firstAvailable = this.availableMethods().find(
              (m) => m.available,
            );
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
          this.availableMethods.set([
            { value: 'original_payment', label: 'Pago original', icon: 'rotate-ccw', available: true },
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
          ? { ...i, quantity: i.quantity + 1 }
          : i,
      ),
    );
  }

  decrementQuantity(orderItemId: number): void {
    this.refundItems.update((items) =>
      items.map((i) =>
        i.orderItem.id === orderItemId && i.quantity > 1
          ? { ...i, quantity: i.quantity - 1 }
          : i,
      ),
    );
  }

  setInventoryAction(orderItemId: number, action: InventoryAction): void {
    this.refundItems.update((items) =>
      items.map((i) => {
        if (i.orderItem.id !== orderItemId) return i;
        return {
          ...i,
          inventoryAction: action,
          locationId: action !== 'no_return' ? i.locationId : null,
        };
      }),
    );
  }

  setDishReason(orderItemId: number, reason: string): void {
    this.refundItems.update((items) =>
      items.map((i) =>
        i.orderItem.id === orderItemId ? { ...i, dishReason: reason } : i,
      ),
    );
  }

  setLocationId(orderItemId: number, locationId: number | null): void {
    this.refundItems.update((items) =>
      items.map((i) =>
        i.orderItem.id === orderItemId ? { ...i, locationId } : i,
      ),
    );
  }

  toggleShipping(): void {
    this.includeShipping.update((v) => !v);
    // Re-fetch preview with updated shipping flag
    this.loadPreview();
  }

  nextStep(): void {
    if (this.currentStep() === 1) {
      // Moving to step 3 → load preview
      this.loadPreview();
    }
    this.currentStep.update((s) => Math.min(s + 1, 2));
  }

  prevStep(): void {
    this.currentStep.update((s) => Math.max(s - 1, 0));
  }

  private buildDto(): CreateRefundRequest {
    const selected = this.selectedItems();
    const method = this.refundMethod();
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
        inventory_action: item.inventoryAction,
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
      refund_method: method,
      reason: this.reason().trim(),
      notes: this.notes.trim() || undefined,
      bank_account_id: bankAccountId,
    };
  }

  loadPreview(): void {
    const orderId = this.order()?.id;
    if (!orderId) return;

    this.isLoadingPreview.set(true);
    // REFUND OVERHAUL — clear any prior error before retrying so the
    // Reintentar button shows a fresh attempt instead of stale text.
    this.previewError.set(null);
    this.ordersService
      .previewRefund(orderId.toString(), this.buildDto())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.preview.set(result);
          this.isLoadingPreview.set(false);
        },
        error: (err) => {
          // REFUND OVERHAUL — capture the backend error so step 3 can
          // render it instead of a blank body. Previously the error was
          // swallowed silently and the operator saw an empty modal.
          this.previewError.set(
            err?.error?.message ||
              err?.message ||
              'No se pudo calcular el resumen del reembolso. Intenta de nuevo.',
          );
          this.isLoadingPreview.set(false);
        },
      });
  }

  submitRefund(): void {
    const orderId = this.order()?.id;
    if (!orderId || this.isProcessing()) return;

    this.isProcessing.set(true);
    this.ordersService
      .createRefund(orderId.toString(), this.buildDto())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isProcessing.set(false);
          this.refundSubmitted.emit();
          this.onModalClosed();
        },
        error: () => {
          this.isProcessing.set(false);
        },
      });
  }

  onModalClosed(): void {
    this.resetState();
    this.closed.emit();
    this.isOpenChange.emit(false);
  }

  private resetState(): void {
    this.currentStep.set(0);
    this.refundItems.set([]);
    this.itemsLoaded.set(false);
    this.reason.set('');
    this.notes = '';
    this.includeShipping.set(false);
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
