import {
  Component,
  ElementRef,
  computed,
  effect,
  forwardRef,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule, NgModel } from '@angular/forms';
import { Subject, catchError, debounceTime, of, switchMap, takeUntil } from 'rxjs';

import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
} from '../../../../../../shared/components';
import { BookingSchedulerModalComponent } from '../../../../../../shared/components/booking-scheduler-modal/booking-scheduler-modal.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { QuantityControlComponent } from '../../../../../../shared/components/quantity-control/quantity-control.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import { StationDepositLegendComponent } from '../../../../../../shared/components/station-deposit-legend/station-deposit-legend.component';
import { CurrencyInputDirective } from '../../../../../../shared/directives/currency-input.directive';
import { listenLineCellKeys } from '../../../../../../shared/utils/line-cell-keys.util';
import { restoreNgModel } from '../../../../../../shared/utils/restore-ng-model.util';
import { PriceTierSelectorComponent } from '../../../price-tiers';
import { POS_CART_MODALS } from '../../cart/pos-cart-modals.template';
import {
  POS_CART_ACTIONS,
  POS_CART_COUPON,
  POS_CART_LINE_BOOKING,
  POS_CART_LINE_EXTRAS,
  POS_CART_LINE_QUANTITY,
  POS_CART_PROMOTIONS,
  POS_CART_STYLES,
} from '../../cart/pos-cart-parts.template';
import { PosCartComponent } from '../../cart/pos-cart.component';
import type { PosCustomer } from '../../models/customer.model';
import type { PaymentMethod } from '../../../../../../shared/models/payment-method.model';
import type { CartItem } from '../../services/pos-cart.service';
import { PosCustomerService } from '../../services/pos-customer.service';
import { PosPaymentService } from '../../services/pos-payment.service';
import { PosRestaurantIntegrationService } from '../../services/pos-restaurant-integration.service';
import { PosSellerCodeService } from '../../services/pos-seller-code.service';
import type { EntregaChoice } from '../pos-checkout-shell/steps/pos-entrega-step.component';
import { PosCustomItemModalComponent } from '../pos-custom-item-modal/pos-custom-item-modal.component';
import { PosCustomerTierButtonComponent } from '../pos-customer-tier-button.component';
import { PosOversellBadgeComponent } from '../pos-oversell-badge/pos-oversell-badge.component';
import { PosPlanPaxStepperComponent } from '../pos-plan-pax-stepper/pos-plan-pax-stepper.component';
import { PosSellerCodeFieldComponent } from '../pos-seller-code-field/pos-seller-code-field.component';
import { PosSessionStatusBarComponent } from '../pos-session-status-bar.component';
import { PosLoyaltyComponent } from '../pos-loyalty/pos-loyalty.component';

/** Preferencia de este equipo: datos de la orden abiertos o resumidos. */
export const DOCUMENT_HEADER_KEY = 'vendix.pos.document.headerOpen';
/** Lista de precios de la orden en curso, para que siga puesta al recargar. */
export const DOCUMENT_TIER_KEY = 'vendix.pos.document.tier';
const CUSTOMER_LOOKUP_DELAY_MS = 250;
const CUSTOMER_LOOKUP_LIMIT = 6;
const CART_SAVE_POLL_MS = 50;

/**
 * QUI-1224 — la venta como documento: arriba los datos de la orden (cliente, tipo
 * de venta, fecha, vendedor, forma de pago, lista de precios y notas), en el
 * centro los ítems en tabla y abajo los totales con el cobro de siempre.
 *
 * Es el MISMO carrito (`PosCartComponent`): cantidades, precios, tarifas,
 * promociones, cupones y botones salen de ahí; aquí solo cambia la plantilla. El
 * buscador de productos se proyecta desde la pantalla del POS.
 */
@Component({
  selector: 'app-pos-document',
  standalone: true,
  imports: [
    FormsModule,
    BadgeComponent,
    BookingSchedulerModalComponent,
    ButtonComponent,
    CurrencyInputDirective,
    IconComponent,
    ModalComponent,
    PosCustomItemModalComponent,
    PosCustomerTierButtonComponent,
    PosLoyaltyComponent,
    PosOversellBadgeComponent,
    PosPlanPaxStepperComponent,
    PosSellerCodeFieldComponent,
    PosSessionStatusBarComponent,
    PriceTierSelectorComponent,
    QuantityControlComponent,
    SelectorComponent,
    StationDepositLegendComponent,
  ],
  providers: [
    {
      provide: PosCartComponent,
      useExisting: forwardRef(() => PosDocumentComponent),
    },
  ],
  styles: [POS_CART_STYLES],
  styleUrl: '../../../../../../shared/styles/order-document.scss',
  template: `
    <article class="doc" [attr.aria-label]="documentTitle()">
      <header class="doc__title">
        <div class="doc__heading">
          <h1>{{ documentTitle() }}</h1>
          <p>
            <span>{{ documentDate() }}</span>
            @if (cashierName()) {
              <span>Cajero: {{ cashierName() }}</span>
            }
          </p>
        </div>
        @if (cashRegisterEnabled()) {
          <app-pos-session-status-bar
            class="doc__cash"
            variant="compact"
            [session]="cashRegisterService.activeSession()"
            [showOpenButton]="true"
            (openClicked)="cashOpenClicked.emit()"
            (closeClicked)="cashCloseClicked.emit()"
            (movementClicked)="cashMovementClicked.emit()"
            (detailClicked)="cashDetailClicked.emit()"
          ></app-pos-session-status-bar>
        }
        <div class="doc__tools">
          @if (!isEmpty()) {
            <app-button
              variant="ghost"
              size="sm"
              ariaLabel="Imprimir ticket"
              [disabled]="ticketPrinting()"
              (clicked)="printTicket()"
            >
              <app-icon slot="icon" name="printer" [size]="15"></app-icon>
              <span class="doc__long">Imprimir</span>
            </app-button>
            <app-button
              variant="ghost"
              size="sm"
              ariaLabel="Vaciar la orden"
              (clicked)="clearCart()"
            >
              <app-icon slot="icon" name="trash-2" [size]="15"></app-icon>
              <span class="doc__long">Vaciar</span>
            </app-button>
          }
        </div>
      </header>

      <section class="doc__data" aria-label="Datos de la orden">
        <button
          type="button"
          class="doc__toggle"
          aria-controls="pos-document-fields"
          [attr.aria-expanded]="headerOpen()"
          (click)="toggleHeader()"
        >
          <app-icon
            [name]="headerOpen() ? 'chevron-up' : 'chevron-down'"
            [size]="15"
          ></app-icon>
          <strong>Datos de la orden</strong>
          @if (!headerOpen()) {
            <span class="doc__resume" data-testid="document-resume">{{ headerSummary() }}</span>
          }
        </button>

        @if (headerOpen()) {
          <div class="doc__fields" id="pos-document-fields">
            <div class="field field--customer" (focusout)="onCustomerFocusOut($event)">
              <label class="field__label" for="pos-document-customer">Cliente</label>
              @if (cartState().customer; as customer) {
                <div class="field__customer">
                  <span class="field__strong" [title]="customerContactTitle(customer)">
                    {{ customerDisplayName(customer) }}
                  </span>
                  <app-pos-customer-tier-button
                    [items]="cartState().items"
                    [tier]="customerTier()"
                    [canApplyTier]="canApplyPricingTier()"
                    (apply)="applyCustomerTier.emit()"
                  />
                  @if (canEditCustomer()) {
                    <button
                      type="button"
                      class="icon-btn"
                      title="Editar datos del cliente"
                      [attr.aria-label]="'Editar datos de ' + customerDisplayName(customer)"
                      [disabled]="editCustomerLoading()"
                      (click)="editCustomer.emit()"
                    >
                      <app-icon name="square-pen" [size]="14"></app-icon>
                    </button>
                  }
                  <button
                    type="button"
                    class="icon-btn"
                    title="Quitar cliente"
                    [attr.aria-label]="'Quitar cliente ' + customerDisplayName(customer)"
                    (click)="clearCustomer.emit()"
                  >
                    <app-icon name="x" [size]="14"></app-icon>
                  </button>
                </div>
              } @else {
                <div class="field__lookup">
                  <input
                    id="pos-document-customer"
                    class="cell-input"
                    type="text"
                    autocomplete="off"
                    placeholder="Consumidor final · busca por nombre o documento"
                    [value]="customerQuery()"
                    (input)="onCustomerQuery($event)"
                    (keydown.enter)="onCustomerEnter($event)"
                    (keydown.escape)="closeCustomerLookup()"
                    (keydown.arrowdown)="focusCustomerResult($event, 0)"
                  />
                  <button
                    type="button"
                    class="icon-btn"
                    title="Crear o buscar cliente"
                    aria-label="Crear o buscar cliente"
                    (click)="openCustomerModal.emit()"
                  >
                    <app-icon name="user-plus" [size]="15"></app-icon>
                  </button>
                  @if (customerLookupOpen()) {
                    <div
                      class="lookup"
                      data-testid="document-customer-results"
                      (mousedown)="$event.preventDefault()"
                    >
                      @if (customerSearching()) {
                        <p class="lookup__hint" role="status">Buscando…</p>
                      } @else if (customerSearchFailed()) {
                        <p class="lookup__hint" role="alert">
                          No se pudo buscar. Revisa tu conexión e intenta de nuevo.
                        </p>
                      } @else {
                        @for (found of customerResults(); track found.id; let i = $index) {
                          <button
                            type="button"
                            class="lookup__option"
                            (click)="pickCustomer(found)"
                            (keydown.arrowdown)="focusCustomerResult($event, i + 1)"
                            (keydown.arrowup)="focusCustomerResult($event, i - 1)"
                            (keydown.escape)="closeCustomerLookup()"
                          >
                            <span>{{ customerDisplayName(found) }}</span>
                            <small>{{ customerDocument(found) || 'Sin documento' }}</small>
                          </button>
                        } @empty {
                          <p class="lookup__hint">No hay clientes con «{{ customerQuery() }}».</p>
                        }
                        <button
                          type="button"
                          class="lookup__option lookup__option--create"
                          (click)="createCustomer()"
                        >
                          <span>+ Crear cliente</span>
                        </button>
                      }
                    </div>
                  }
                </div>
              }
            </div>

            <div class="field">
              <span class="field__label">Documento</span>
              <span class="field__value" data-testid="document-customer-id">
                {{ customerDocument(cartState().customer) || '—' }}
              </span>
            </div>

            @if (!isQuotationMode() && !isLayawayMode() && !isEditMode()) {
              <div class="field field--type">
                <span class="field__label" id="pos-document-type">Tipo de venta</span>
                <div class="segmented" role="group" aria-labelledby="pos-document-type">
                  @for (option of saleTypeOptions(); track option.value) {
                    <button
                      type="button"
                      [attr.aria-pressed]="effectiveSaleType() === option.value"
                      [class.is-active]="effectiveSaleType() === option.value"
                      (click)="saleType.set(option.value)"
                    >
                      {{ option.label }}
                    </button>
                  }
                </div>
              </div>
            }

            <div class="field field--seller">
              @if (sellerCode.enabled()) {
                <app-pos-seller-code-field
                  [orderId]="sellerOrderId()"
                  [askWithoutSeller]="askSellerWithoutOwner()"
                ></app-pos-seller-code-field>
              } @else {
                <span class="field__label">Vendedor</span>
                <span class="field__value">{{ cashierName() || '—' }}</span>
              }
            </div>

            @if (!isQuotationMode() && !isLayawayMode() && !isEditMode()) {
              <div class="field">
                <label class="field__label" for="pos-document-method">Forma de pago</label>
                <app-selector
                  [id]="'pos-document-method'"
                  size="sm"
                  placeholder="Se elige al cobrar"
                  [options]="paymentMethodOptions()"
                  [value]="paymentMethodId() ?? ''"
                  (valueChange)="onPaymentMethodChange($event)"
                ></app-selector>
              </div>
            }

            @if (!isSavedOrder() && canApplyPricingTier() && availableTiers().length > 0) {
              <div class="field">
                <label class="field__label" for="pos-document-tier">Lista de precios</label>
                <app-selector
                  [id]="'pos-document-tier'"
                  size="sm"
                  [options]="tierOptions()"
                  [value]="headerTierId() ?? 0"
                  (valueChange)="onHeaderTierChange($event)"
                ></app-selector>
              </div>
            }

            <div class="field field--notes">
              <label class="field__label" for="pos-document-notes">Notas</label>
              <input
                id="pos-document-notes"
                class="cell-input"
                type="text"
                maxlength="1000"
                placeholder="Nota interna para el equipo"
                [value]="cartState().notes ?? ''"
                (change)="onNotesCommit($event)"
              />
            </div>
          </div>
        }
      </section>

      <div class="doc__search">
        <ng-content></ng-content>
      </div>

      <div class="doc__lines">
        <div class="lines" role="table" aria-label="Productos de la orden">
          <div class="lines__head" role="row">
            <span role="columnheader">#</span>
            <span role="columnheader">Código</span>
            <span role="columnheader">Producto</span>
            <span role="columnheader">Cantidad</span>
            <span role="columnheader">Unidad</span>
            <span role="columnheader" class="num">Precio</span>
            <span role="columnheader" class="num">Descuento</span>
            <span role="columnheader" class="num">Impuesto</span>
            <span role="columnheader" class="num">Subtotal</span>
            <span role="columnheader"><span class="sr-only">Quitar</span></span>
          </div>
          @if (isEmpty()) {
            <p class="lines__empty" role="status">
              La orden no tiene productos. Escanea, escribe un código o abre la
              búsqueda con <kbd>F2</kbd>.
            </p>
          }
          @for (item of cartState().items; track item.id; let i = $index) {
            <div
              class="line"
              role="row"
              data-purpose="cart-item"
              [attr.data-line-id]="item.id"
              [class.is-active]="activeLineId() === item.id"
              (click)="activeLineId.set(item.id)"
              (focusin)="activeLineId.set(item.id)"
            >
              <span class="line__index" role="cell">{{ i + 1 }}</span>
              <span class="line__code" role="cell" [title]="lineCode(item)">{{
                lineCode(item) || '—'
              }}</span>
              <div class="line__product" role="cell">
                <span class="line__name">
                  <strong>{{ item.product.name }}</strong>
                  @if (item.variant_display_name) {
                    <span>{{ item.variant_display_name }}</span>
                  }
                  @if (getOversellDetail(item); as detail) {
                    <app-pos-oversell-badge [detail]="detail"></app-pos-oversell-badge>
                  }
                </span>
                @if (item.description) {
                  <small>{{ item.description }}</small>
                }
${POS_CART_LINE_EXTRAS}
${POS_CART_LINE_BOOKING}
                <div class="line__extras">
                  @if (canShowTierSelector(item)) {
                    <app-price-tier-selector
                      [tiers]="visibleTiersForItem(item)"
                      [selectedTierId]="item.applied_price_tier_id ?? null"
                      [unitsPerPackage]="item.units_per_package ?? null"
                      (selectedTierIdChange)="onTierChange(item, $event)"
                    ></app-price-tier-selector>
                  } @else if (item.applied_price_tier_name) {
                    <small>{{ item.applied_price_tier_name }}</small>
                  }
                  <button
                    type="button"
                    class="line__link"
                    [attr.aria-label]="
                      (item.notes ? 'Editar nota de ' : 'Agregar nota a ') + item.product.name
                    "
                    (click)="openItemNote(item)"
                  >
                    {{ item.notes ? 'Nota: ' + item.notes : '+ Nota' }}
                  </button>
                </div>
              </div>
              <div class="line__qty" role="cell">
${POS_CART_LINE_QUANTITY}
              </div>
              <span class="line__unit" role="cell">{{ lineUnit(item) }}</span>
              <div class="line__price num" role="cell">
                @if (canTypePrice(item)) {
                  <input
                    appCurrencyInput
                    #priceField="ngModel"
                    class="cell-input num"
                    [selectOnFocus]="true"
                    [ngModel]="item.finalPrice"
                    [ngModelOptions]="{ standalone: true }"
                    (ngModelChange)="onPriceTyped(item, $event)"
                    (blur)="commitTypedPrice(item, priceField)"
                    (keydown.escape)="discardTypedPrice($event, item, priceField)"
                    [attr.aria-label]="'Precio de ' + item.product.name + unitPriceSuffix(item)"
                  />
                  @if (unitPriceSuffix(item); as suffix) {
                    <small class="line__per">por {{ suffix.slice(1) }}</small>
                  }
                  @if (item.isPriceOverridden && item.itemType !== 'custom') {
                    <button
                      type="button"
                      class="line__link"
                      title="Escribir el motivo del cambio de precio"
                      (click)="editItemPrice(item)"
                    >
                      Editado · motivo
                    </button>
                  }
                } @else {
                  <span>{{ formatCurrency(item.finalPrice) }}{{ unitPriceSuffix(item) }}</span>
                  @if (canEditItemPrice(item)) {
                    <button type="button" class="line__link" (click)="editItemPrice(item)">
                      Editar
                    </button>
                  }
                }
              </div>
              <span
                class="line__discount num"
                role="cell"
                [class.has-discount]="getItemDiscountAmount(item) > 0"
              >
                <small class="line__tag">Descuento</small>
                {{ getItemDiscountAmount(item) > 0 ? '-' + formatCurrency(getItemDiscountAmount(item)) : '—' }}
              </span>
              <span class="line__tax num" role="cell">
                <small class="line__tag">Impuesto</small>
                {{ formatCurrency(getItemTaxAmount(item)) }}
              </span>
              <strong class="line__total num" role="cell">{{
                formatCurrency(item.totalPrice)
              }}</strong>
              <span class="line__remove" role="cell">
                <button
                  type="button"
                  class="icon-btn"
                  title="Quitar (Supr)"
                  [attr.aria-label]="'Quitar ' + item.product.name + ' de la orden'"
                  (click)="$event.stopPropagation(); removeFromCart(item.id)"
                >
                  <app-icon name="trash-2" [size]="15"></app-icon>
                </button>
              </span>
            </div>
          }
        </div>
      </div>

      <footer class="doc__footer">
        <div class="doc__benefits">
          @if (!isQuotationMode() && !isLayawayMode()) {
            <app-pos-loyalty />
          }
${POS_CART_COUPON}
${POS_CART_PROMOTIONS}
          @if (getPromotionDiscounts().length > 0 || getAppliedCoupon()) {
            <small>Estimación. El total final se confirma al cobrar.</small>
          }
          <p class="doc__keys" aria-label="Atajos de teclado">
            <span><kbd>F2</kbd> Buscar</span>
            <span><kbd>F4</kbd> Cliente</span>
            <span><kbd>↑</kbd><kbd>↓</kbd> Línea</span>
            <span><kbd>F8</kbd> Cantidad</span>
            <span><kbd>Supr</kbd> Quitar</span>
            <span><kbd>F9</kbd> {{ isQuotationMode() || isLayawayMode() ? 'Crear' : 'Cobrar' }}</span>
          </p>
        </div>
        <dl class="doc__totals" aria-live="polite" aria-atomic="true">
          <div>
            <dt>Subtotal</dt>
            <dd>{{ formatCurrency(summary().subtotal || 0) }}</dd>
          </div>
          @if (summary().discountAmount > 0) {
            <div>
              <dt>Descuento aplicado</dt>
              <dd>-{{ formatCurrency(summary().discountAmount) }}</dd>
            </div>
          }
          <div>
            <dt>Impuestos</dt>
            <dd>{{ formatCurrency(summary().taxAmount || 0) }}</dd>
          </div>
          @if (withholdingAmount() > 0) {
            <div>
              <dt>Retención</dt>
              <dd>-{{ formatCurrency(withholdingAmount()) }}</dd>
            </div>
          }
          <div class="doc__total">
            <dt>{{ withholdingAmount() > 0 ? 'Total a cobrar' : 'Total a pagar' }}</dt>
            <dd>{{ formatCurrency(netTotal()) }}</dd>
          </div>
        </dl>
        <div class="doc__actions">
${POS_CART_ACTIONS}
        </div>
      </footer>
    </article>

${POS_CART_MODALS}
  `,
})
export class PosDocumentComponent extends PosCartComponent {
  protected readonly sellerCode = inject(PosSellerCodeService);
  private readonly customerLookup = inject(PosCustomerService);
  private readonly paymentCatalog = inject(PosPaymentService);
  private readonly restaurant = inject(PosRestaurantIntegrationService);
  private readonly documentHost = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly documentDate = input('');
  readonly cashierName = input('');
  /** Número de la orden que se está editando, si la hay. */
  readonly orderNumber = input<string | null>(null);
  /** Orden guardada cuyo vendedor se muestra; `null` = venta nueva. */
  readonly sellerOrderId = input<number | null>(null);
  /** Exigir el código si esa orden no tiene vendedor (mesa abierta por el comensal), igual que el cobro. */
  readonly askSellerWithoutOwner = input(false);
  /** Tipo con el que abriría el cobro si el cajero no elige ninguno. */
  readonly defaultSaleType = input<EntregaChoice>('llevar');

  /** `null` = sin elegir: el cobro abre con el de siempre. */
  readonly saleType = model<EntregaChoice | null>(null);
  /** `null` = sin elegir: el cobro preselecciona el de siempre. */
  readonly paymentMethodId = model<string | null>(null);

  /** Código leído con el cursor dentro de una celda de la tabla. */
  readonly codeScanned = output<string>();

  readonly headerOpen = signal(readHeaderOpen());
  readonly activeLineId = signal<string | null>(null);
  readonly headerTierId = signal<number | null>(null);

  readonly customerQuery = signal('');
  readonly customerResults = signal<PosCustomer[]>([]);
  readonly customerSearching = signal(false);
  readonly customerSearchFailed = signal(false);
  readonly customerLookupOpen = signal(false);
  private readonly customerQuery$ = new Subject<string>(); // LEGÍTIMO — debounce + cancelación de la búsqueda anterior

  private readonly paymentMethods = signal<PaymentMethod[]>([]);
  private typedPrice: { itemId: string; value: number | null } | null = null;
  /** Líneas que el cajero dejó en precio normal aunque la orden tenga lista. */
  private readonly normalPriceLines = new Set<string>();

  /** Al cambiar la lista de la orden, la anterior que aún se consulta ya no se aplica. */
  private readonly headerTierChanged$ = new Subject<void>(); // LEGÍTIMO — cancela consultas en curso

  private waitingForSave = false;

  /** En una orden guardada la lista de precios no se puede cambiar desde aquí. */
  protected readonly isSavedOrder = computed(() => this.cartState().linkedOrderId != null);

  readonly documentTitle = computed(() => {
    if (this.isQuotationMode()) return 'Cotización';
    if (this.isLayawayMode()) return 'Plan separé';
    if (this.isEditMode()) return `Orden de venta #${this.orderNumber() ?? ''}`.trim();
    return 'Orden de venta';
  });

  readonly saleTypeOptions = computed<{ value: EntregaChoice; label: string }[]>(() => [
    ...(this.restaurant.isRestaurantMode()
      ? [{ value: 'mesa' as const, label: 'Mesa' }]
      : []),
    { value: 'llevar', label: 'Para llevar' },
    { value: 'enviar', label: 'Domicilio' },
  ]);

  readonly effectiveSaleType = computed(() => this.saleType() ?? this.defaultSaleType());

  readonly paymentMethodOptions = computed<SelectorOption[]>(() => [
    { value: '', label: 'Se elige al cobrar' },
    ...this.paymentMethods()
      .filter((method) => method.enabled !== false)
      .map((method) => ({ value: String(method.id), label: method.name })),
  ]);

  readonly tierOptions = computed<SelectorOption[]>(() => [
    { value: 0, label: 'Precio normal' },
    ...this.availableTiers().map((tier) => ({ value: tier.id, label: tier.name })),
  ]);

  readonly headerSummary = computed(() => {
    const state = this.cartState();
    const parts = [
      state.customer
        ? [this.customerDisplayName(state.customer), this.customerDocument(state.customer)]
            .filter(Boolean)
            .join(' ')
        : 'Consumidor final',
    ];
    if (!this.isQuotationMode() && !this.isLayawayMode() && !this.isEditMode()) {
      const type = this.saleTypeOptions().find((o) => o.value === this.effectiveSaleType());
      if (type) parts.push(type.label);
      const method = this.paymentMethodOptions().find(
        (o) => o.value !== '' && o.value === this.paymentMethodId(),
      );
      if (method) parts.push(method.label);
    }
    const tier = this.availableTiers().find((t) => t.id === this.headerTierId());
    if (tier) parts.push(tier.name);
    if (state.notes) parts.push(`Nota: ${state.notes}`);
    return parts.join(' · ');
  });

  constructor() {
    super();

    this.destroyRef.onDestroy(
      listenLineCellKeys(this.documentHost.nativeElement, {
        getDraft: () => this.typedPrice,
        setDraft: (draft) => (this.typedPrice = draft),
        onScan: (code) => void this.emitScannedCode(code),
        onArrow: (step) => this.moveActiveLine(step),
      }),
    );

    this.paymentCatalog
      .getPaymentMethods()
      .pipe(
        catchError(() => of([] as PaymentMethod[])),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((methods) => this.paymentMethods.set(methods ?? []));

    this.customerQuery$
      .pipe(
        debounceTime(CUSTOMER_LOOKUP_DELAY_MS),
        switchMap((query) =>
          query
            ? this.customerLookup
                .searchCustomers({ query, limit: CUSTOMER_LOOKUP_LIMIT })
                .pipe(catchError(() => of(null)))
            : of({ data: [] as PosCustomer[] }),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((page) => {
        this.customerSearching.set(false);
        this.customerSearchFailed.set(page === null);
        this.customerResults.set(page?.data ?? []);
      });

    // Al cerrar o vaciar la venta, la siguiente empieza con precio normal. Al
    // recargar, la venta recuperada conserva la lista que tenía.
    let hadItems = false;
    effect(() => {
      const { items, linkedOrderId } = this.cartState();
      untracked(() => {
        if (linkedOrderId != null) {
          if (this.headerTierId() !== null) this.setHeaderTier(null);
        } else if (items.length > 0 && !hadItems) this.restoreHeaderTier(items);
        else if (items.length === 0 && hadItems) this.setHeaderTier(null);
        hadItems = items.length > 0;
        this.forgetNormalPriceLines(items);
        if (items.length === 0) {
          this.activeLineId.set(null);
        } else if (!items.some((item) => item.id === this.activeLineId())) {
          this.activeLineId.set(null);
        }
      });
    });
  }

  // ── Datos de la orden ────────────────────────────────────────────────────

  toggleHeader(): void {
    this.setHeaderOpen(!this.headerOpen());
  }

  private setHeaderOpen(open: boolean): void {
    this.headerOpen.set(open);
    try {
      localStorage.setItem(DOCUMENT_HEADER_KEY, open ? '1' : '0');
    } catch {
      // Sin almacenamiento la preferencia dura lo que dure la pantalla.
    }
  }

  customerDocument(
    customer: { document_type?: string | null; document_number?: string | null } | null | undefined,
  ): string {
    return [customer?.document_type, customer?.document_number].filter(Boolean).join(' ');
  }

  onCustomerQuery(event: Event): void {
    const query = (event.target as HTMLInputElement).value;
    const text = query.trim();
    this.customerQuery.set(query);
    this.customerLookupOpen.set(text.length > 0);
    this.customerSearching.set(text.length > 0);
    this.customerSearchFailed.set(false);
    this.customerQuery$.next(text);
  }

  onCustomerEnter(event: Event): void {
    event.preventDefault();
    if (!this.customerQuery().trim() || this.customerSearching()) return;
    const first = this.customerResults()[0];
    if (first) this.pickCustomer(first);
  }

  pickCustomer(customer: PosCustomer): void {
    this.closeCustomerLookup();
    this.customerSelected.emit(customer);
  }

  createCustomer(): void {
    this.closeCustomerLookup();
    this.openCustomerModal.emit();
  }

  closeCustomerLookup(): void {
    this.customerQuery.set('');
    this.customerLookupOpen.set(false);
    this.customerSearching.set(false);
    this.customerResults.set([]);
    this.customerQuery$.next('');
  }

  onCustomerFocusOut(event: FocusEvent): void {
    const box = event.currentTarget as HTMLElement;
    const next = event.relatedTarget as Node | null;
    if (!next || !box.contains(next)) this.customerLookupOpen.set(false);
  }

  focusCustomerResult(event: Event, index: number): void {
    if (!this.customerLookupOpen()) return;
    event.preventDefault();
    const host = this.documentHost.nativeElement;
    if (index < 0) {
      host.querySelector<HTMLElement>('#pos-document-customer')?.focus();
      return;
    }
    const options = host.querySelectorAll<HTMLElement>('.lookup__option');
    options[Math.min(index, options.length - 1)]?.focus();
  }

  onPaymentMethodChange(value: string | number | null): void {
    this.paymentMethodId.set(value === null || value === '' ? null : String(value));
  }

  onNotesCommit(event: Event): void {
    this.onStaffNoteChange((event.target as HTMLInputElement).value.trim());
  }

  // ── Lista de precios de la orden ─────────────────────────────────────────

  onHeaderTierChange(value: string | number | null): void {
    const tierId = Number(value) || null;
    const previous = this.headerTierId();
    if (tierId === previous) return;
    this.setHeaderTier(tierId);
    // Un precio escrito a mano manda sobre la lista: no se toca.
    const items = this.cartState().items.filter((item) => !item.isPriceOverridden);
    const eligible =
      tierId === null ? [] : items.filter((item) => this.acceptsTier(item, tierId));
    // Las que tenían la lista anterior y no aceptan la nueva vuelven a precio normal.
    const restored =
      previous === null
        ? []
        : items.filter(
            (item) => item.applied_price_tier_id === previous && !eligible.includes(item),
          );
    this.applyTier(restored, null);
    this.applyTier(eligible, tierId);

    const notices: string[] = [];
    if (tierId !== null && items.length > eligible.length) {
      notices.push(
        eligible.length === 0
          ? 'Ningún producto de la orden tiene esa lista de precios.'
          : 'Algunos productos no tienen esa lista de precios.',
      );
    }
    if (restored.length > 0 && tierId !== null) {
      notices.push('Los que tenían la lista anterior vuelven a su precio normal.');
    }
    if (items.length < this.cartState().items.length) {
      notices.push('Los precios escritos a mano no cambian.');
    }
    if (notices.length > 0) this.toastService.info(notices.join(' '));
  }

  /** El POS aplicó o quitó la lista del cliente en las líneas: arriba se ve igual. */
  onCustomerTierApplied(tierId: number | null): void {
    if (this.isSavedOrder()) return;
    const items = this.cartState().items.filter((item) => !item.isPriceOverridden);
    const current = this.headerTierId();
    if (tierId === null) {
      if (!items.some((item) => item.applied_price_tier_id === current)) this.setHeaderTier(null);
      return;
    }
    // Si el cajero la aplicó solo a algunas líneas, no es la lista de toda la orden.
    const pending = items.some(
      (item) => item.applied_price_tier_id !== tierId && this.acceptsTier(item, tierId),
    );
    if (!pending && this.availableTiers().some((tier) => tier.id === tierId)) {
      this.setHeaderTier(tierId);
    }
  }

  override onTierChange(item: CartItem, tierId: number | null): void {
    super.onTierChange(item, tierId);
    if (tierId === null) this.normalPriceLines.add(lineKey(item));
  }

  /** Se olvida al quitar la línea o al ponerle una lista. */
  private forgetNormalPriceLines(items: CartItem[]): void {
    const normal = new Set(
      items.filter((item) => item.applied_price_tier_id == null).map(lineKey),
    );
    for (const key of this.normalPriceLines) {
      if (!normal.has(key)) this.normalPriceLines.delete(key);
    }
  }

  private setHeaderTier(tierId: number | null): void {
    this.headerTierChanged$.next();
    this.headerTierId.set(tierId);
    this.normalPriceLines.clear();
    try {
      if (tierId === null) localStorage.removeItem(DOCUMENT_TIER_KEY);
      else localStorage.setItem(DOCUMENT_TIER_KEY, String(tierId));
    } catch {
      // Sin almacenamiento la lista dura lo que dure la pantalla.
    }
  }

  /** Solo si alguna línea la lleva: si no, lo guardado es de otra venta. */
  private restoreHeaderTier(items: CartItem[]): void {
    if (this.headerTierId() !== null) return;
    try {
      const saved = Number(localStorage.getItem(DOCUMENT_TIER_KEY)) || null;
      if (saved !== null && items.some((item) => item.applied_price_tier_id === saved)) {
        this.headerTierId.set(saved);
        for (const item of items) {
          if (item.applied_price_tier_id == null && !item.isPriceOverridden) {
            this.normalPriceLines.add(lineKey(item));
          }
        }
      }
    } catch {
      // Sin almacenamiento empieza en precio normal.
    }
  }

  /**
   * El POS avisa que entró un producto (barra, ventana o lector): su línea toma
   * la lista de precios de la orden. No toca un precio escrito a mano, la
   * presentación que trajo el código de barras ni una línea que el cajero dejó
   * en precio normal.
   */
  onProductAdded(productId: string | number): void {
    const tierId = this.headerTierId();
    if (tierId === null) return;
    this.applyTier(
      this.cartState().items.filter(
        (item) =>
          String(item.product.id) === String(productId) &&
          !item.isPriceOverridden &&
          !this.normalPriceLines.has(lineKey(item)) &&
          (item.applied_price_tier_id == null || item.applied_price_tier_id === tierId) &&
          this.acceptsTier(item, tierId),
      ),
      tierId,
    );
  }

  private acceptsTier(item: CartItem, tierId: number): boolean {
    return (
      this.canShowTierSelector(item) &&
      this.visibleTiersForItem(item).some((tier) => tier.id === tierId)
    );
  }

  private applyTier(items: CartItem[], tierId: number | null): void {
    if (items.length === 0) return;
    const tier = this.availableTiers().find((candidate) => candidate.id === tierId) ?? null;
    this.cartService
      .applyTierToCartItems(
        items.map((item) => item.id),
        tier,
      )
      .pipe(takeUntil(this.headerTierChanged$), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: () => this.toastService.error('No se pudo aplicar la lista de precios'),
      });
  }

  // ── Líneas ───────────────────────────────────────────────────────────────

  lineCode(item: CartItem): string {
    return item.variant_sku || item.product.sku || '';
  }

  lineUnit(item: CartItem): string {
    if (item.is_weight_product) return item.weight_unit || 'kg';
    if (this.isPackageLine(item)) return `Paquete ×${item.units_per_package}`;
    return item.sale_unit_code || 'und';
  }

  /** El precio de grupo de un paquete por persona se edita en su propia ventana. */
  canTypePrice(item: CartItem): boolean {
    return this.canEditItemPrice(item) && !this.cartService.planPriceEditHints(item);
  }

  onPriceTyped(item: CartItem, value: number | null): void {
    this.typedPrice = { itemId: item.id, value };
  }

  commitTypedPrice(item: CartItem, field: NgModel): void {
    const typed = this.typedPrice;
    this.typedPrice = null;
    if (!typed || typed.itemId !== item.id) {
      this.showRealPrice(item, field);
      return;
    }
    if (typed.value === null || typed.value < 0 || typed.value === item.finalPrice) {
      this.showRealPrice(item, field);
      return;
    }
    this.commitItemPrice(item, typed.value, item.priceOverrideReason, () => {
      // Si ya está escribiendo otro precio en esta línea, no se le borra.
      if (this.typedPrice?.itemId !== item.id) this.showRealPrice(item, field);
    });
  }

  discardTypedPrice(event: Event, item: CartItem, field: NgModel): void {
    this.typedPrice = null;
    this.showRealPrice(item, field);
    (event.target as HTMLElement).blur();
  }

  /** La celda nunca muestra un precio distinto del que se cobra. */
  private showRealPrice(item: CartItem, field: NgModel): void {
    const line = this.cartState().items.find((current) => current.id === item.id) ?? item;
    restoreNgModel(field, line.finalPrice);
  }

  /** En una orden guardada, el precio que se acaba de escribir se guarda primero. */
  private async emitScannedCode(code: string): Promise<void> {
    await this.cartSaved();
    if (!this.destroyRef.destroyed) this.codeScanned.emit(code);
  }

  private cartSaved(): Promise<void> {
    return this.cartIdle(() => this.cartService.loading());
  }

  private async cartIdle(busy: () => boolean): Promise<void> {
    while (busy() && !this.destroyRef.destroyed) {
      await new Promise((resolve) => setTimeout(resolve, CART_SAVE_POLL_MS));
    }
  }

  // ── Teclado ──────────────────────────────────────────────────────────────

  /**
   * Atajos de la orden. El POS ya comprobó que no hay ventanas abiertas. Devuelve
   * `true` si la tecla era de aquí (F2, buscar productos, la atiende el POS).
   */
  handleShortcut(event: KeyboardEvent): boolean {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    switch (event.key) {
      case 'F4':
        this.focusCustomer();
        return true;
      case 'F8':
        this.focusActiveQuantity();
        return true;
      case 'F9':
        this.runPrimaryAction();
        return true;
      default:
        break;
    }
    if (isEditableTarget(event.target)) return false;
    switch (event.key) {
      case 'ArrowDown':
        return this.moveActiveLine(1);
      case 'ArrowUp':
        return this.moveActiveLine(-1);
      case 'Delete': {
        const active = this.activeLineId();
        if (!active) return false;
        // Sostenida no sigue borrando: una pulsación, una línea.
        if (event.repeat) return true;
        this.moveActiveLine(this.isLastLine(active) ? -1 : 1);
        this.removeFromCart(active);
        return true;
      }
      default:
        return false;
    }
  }

  private runPrimaryAction(): void {
    // Las cuentas divididas se cobran desde la orden, aunque aquí no haya líneas.
    const chargesAccounts =
      this.hasFinancialSplit() && !this.isQuotationMode() && !this.isLayawayMode();
    void this.whenSaved(() => {
      if (this.isCharging()) return;
      if (this.isQuotationMode()) this.quote.emit();
      else if (this.isLayawayMode()) this.layaway.emit();
      else if (this.hasFinancialSplit()) this.chargeAccounts.emit();
      else super.proceedToPayment();
    }, chargesAccounts);
  }

  // Los botones esperan igual que F9: el toque que los pulsa también saca el
  // cursor de la celda, y el precio apenas sale hacia el servidor.
  override proceedToPayment(): void {
    this.runPrimaryAction();
  }

  override requestChargeAccounts(): void {
    this.runPrimaryAction();
  }

  override requestQuote(): void {
    this.runPrimaryAction();
  }

  override requestLayaway(): void {
    this.runPrimaryAction();
  }

  override requestSaveDraft(): void {
    void this.whenSaved(() => this.saveDraft.emit());
  }

  override async printTicket(): Promise<void> {
    await this.whenSaved(() => super.printTicket());
  }

  /**
   * Ejecuta `action` cuando lo escrito quedó guardado; si se rechazó algo, no.
   * Con la orden vacía solo sigue si `allowEmpty`.
   */
  private async whenSaved(
    action: () => void | Promise<void>,
    allowEmpty = false,
  ): Promise<void> {
    if ((this.isEmpty() && !allowEmpty) || this.waitingForSave) return;
    const rejected = this.cartService.rejectedSaveCount();
    // Un precio o una nota a medio escribir se guarda antes de seguir. En
    // tableta el toque puede no quitar el cursor de la celda.
    const active = document.activeElement as HTMLElement | null;
    if (isEditableTarget(active) && this.documentHost.nativeElement.contains(active)) {
      active?.blur();
    }
    // Una lista de precios o un cupón en camino también cambia lo que se cobra o imprime.
    const busy = () =>
      this.cartService.loading() ||
      this.cartService.applyingTier() ||
      this.cartService.couponChecking();
    if (busy()) {
      this.waitingForSave = true;
      await this.cartIdle(busy);
      this.waitingForSave = false;
      // El cajero revisa lo que el servidor rechazó antes de seguir.
      if (
        this.destroyRef.destroyed ||
        this.cartService.rejectedSaveCount() !== rejected ||
        (this.isEmpty() && !allowEmpty)
      ) {
        return;
      }
    }
    await action();
  }

  private focusCustomer(): void {
    if (this.cartState().customer) {
      this.openCustomerModal.emit();
      return;
    }
    if (!this.headerOpen()) this.headerOpen.set(true);
    setTimeout(() =>
      this.documentHost.nativeElement
        .querySelector<HTMLElement>('#pos-document-customer')
        ?.focus(),
    );
  }

  /** La línea activa o, si no hay, la última que entró (el carrito la pone de primera). */
  private focusActiveQuantity(): void {
    const items = this.cartState().items;
    if (items.length === 0) return;
    const lineId = this.activeLineId() ?? items[0].id;
    this.activeLineId.set(lineId);
    const cell = this.lineElement(lineId)?.querySelector('.line__qty');
    const field = cell?.querySelector<HTMLInputElement>('input:not(:disabled)');
    if (field) {
      field.focus();
      field.select();
      return;
    }
    // Peso o medida: la cantidad se cambia en su propia ventana.
    cell?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.click();
  }

  private moveActiveLine(step: 1 | -1): boolean {
    const items = this.cartState().items;
    if (items.length === 0) return false;
    const current = items.findIndex((item) => item.id === this.activeLineId());
    const next =
      current < 0
        ? step > 0
          ? 0
          : items.length - 1
        : Math.min(items.length - 1, Math.max(0, current + step));
    this.activeLineId.set(items[next].id);
    this.lineElement(items[next].id)?.scrollIntoView?.({ block: 'nearest' });
    return true;
  }

  private isLastLine(lineId: string): boolean {
    const items = this.cartState().items;
    return items[items.length - 1]?.id === lineId;
  }

  private lineElement(lineId: string): HTMLElement | null {
    const lines = this.documentHost.nativeElement.querySelectorAll<HTMLElement>('.line');
    return Array.from(lines).find((line) => line.dataset['lineId'] === lineId) ?? null;
  }
}

/** La misma línea aunque cambie su id: al guardar una orden, el carrito se recarga. */
function lineKey(item: CartItem): string {
  const options = [...(item.option_ids ?? [])].sort().join(',');
  return [item.product.id, item.variant_id ?? '', options].join('|');
}

function isEditableTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return (
    !!element &&
    (['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) || element.isContentEditable)
  );
}

function readHeaderOpen(): boolean {
  try {
    const saved = localStorage.getItem(DOCUMENT_HEADER_KEY);
    if (saved !== null) return saved === '1';
  } catch {
    // Sin almacenamiento manda el tamaño de la pantalla.
  }
  return typeof window === 'undefined' || window.innerWidth >= 768;
}
