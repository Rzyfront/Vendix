import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';

import {
  ModalComponent,
  IconComponent,
  SpinnerComponent,
  StationDepositLegendComponent,
  ToastService,
} from '../../../../../../shared/components';
import type { StepsLineItem, PaymentSubmit } from '../../../../../../shared/components';
import {
  consumableDepositOffCounterBlocker,
  linesMissingStationCharge,
  STATION_QUOTE_RETRY_MESSAGE,
  stationChargeLegend,
  stationChargeOf,
} from '../../utils/pos-station-deposit.util';
import {
  QUICK_SALE_KEY,
  canFireQuickSale,
  isTextEntryTarget,
  type QuickSaleFacts,
} from '../../utils/pos-checkout-keys.util';
import { CurrencyPipe, CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { PosCustomerSelectorComponent } from '../pos-customer-selector/pos-customer-selector.component';
import { PosCustomerQuickEditComponent } from '../pos-customer-quick-edit/pos-customer-quick-edit.component';
import { isSharedFinalConsumerCustomer } from '../../utils/customer-quick-edit.util';
import { returnedMoneyBlocker } from '../../utils/returned-money.util';
import {
  PosEntregaStepComponent,
  EntregaChoice,
  type PedidoMethodsStatus,
} from './steps/pos-entrega-step.component';
import { PosPaymentStepComponent } from './steps/pos-payment-step.component';
import type { PosPaymentCta, PosReservationContext } from './steps/pos-payment-step.component';
import { PosShippingStepComponent } from './steps/pos-shipping-step.component';
import { PosShippingQuoteNoticeComponent } from './steps/pos-shipping-quote-notice.component';
import { PosShippingService } from '../../services/pos-shipping.service';
import { Router } from '@angular/router';
import {
  OpenTableSessionResult,
  PosRestaurantIntegrationService,
} from '../../services/pos-restaurant-integration.service';
import { PaymentMethod, PosPaymentService } from '../../services/pos-payment.service';
import { PosCartService } from '../../services/pos-cart.service';
import {
  CartState,
  CartItem,
  hasShipmentContext,
  isServiceReservationSale,
  tableLineOptionIds,
} from '../../models/cart.model';
import { PosCustomer } from '../../models/customer.model';
import { PosShippingSaleData, type PosShippingMethod } from '../../models/shipping.model';
import { FulfillmentType } from '../pos-fulfillment-selector.component';
import { PosOrderCreateResult } from '../../models/order.model';
// F-003 (C.8) — `it.taxAmount` es el total DE LÍNEA; el editor
// (`orders.service.ts` `updateOrderFromEditor`) trata `tax_amount_item` como
// POR-UNIDAD para líneas sin `product_id`. Mismo `resolveLineUnits` +
// división que `pos-payment.service.ts`/`pos-order.service.ts` ya usan.
import {
  countSummaryQuantity,
  formatSaleQuantity,
  isSaleUnitLine as isLineCapturedInSaleUnit,
  PRESENTATION_ON_TABLE_MESSAGE,
  isPresentationLine,
  resolveLineUnits,
  scannedBarcodeOf,
  weightPayload,
} from '../../utils/line-units.util';
import {
  applyPosWithholding,
  resolvePosSaleWithholding,
} from '../../utils/pos-withholding-collect.util';
import { preferredEstablishment } from '../../../../../../shared/utils/customer-establishment-rows.util';
import { customerDisplayName } from '../../../../../../shared/utils/customer-display-name.util';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { ERROR_MESSAGES } from '../../../../../../core/utils/error-messages';
import { formatStockWarningSummary } from '../../../../../../core/utils/stock-shortage.util';
import { focusFirstInvalid } from '../../../../../../core/utils/focus-first-invalid';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { PosHolderWarningComponent } from '../pos-holder-warning.component';
import { PosWithholdingCertificateNoticeComponent } from '../pos-withholding-certificate-notice.component';
import { PosWithholdingCertificateService } from '../../services/pos-withholding-certificate.service';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { StoreOrdersService } from '../../../orders/services/store-orders.service';
import { of } from 'rxjs';
import { catchError, map, switchMap, tap } from 'rxjs/operators';
import { RoomChargeModalComponent } from '../../../hospitality/reservations/components/room-charge-modal/room-charge-modal.component';
import { LodgingReservationsService } from '../../../hospitality/reservations/services/lodging-reservations.service';
import { InHouseRoom } from '../../../hospitality/reservations/interfaces/folio.interface';

export type CheckoutIntent = 'pickup' | 'delivery';
export type { EntregaChoice };

/**
 * Fase 5·B1 — `app-pos-checkout-shell`.
 *
 * SHELL con stepper que unifica el checkout POS. En B1 cubre el flujo
 * NO-delivery (pago sin envío) con dos pasos: **Cobro** (hospeda el
 * `app-pos-payment-step`) y **Cliente** (toggle anónimo/cliente + selector), cuyo
 * ORDEN es dinámico según la matriz documentada en {@link PosCheckoutShellComponent.steps}.
 * El Resumen es un rail fijo. El shell es dueño del flag `isAnonymousSale` y lo
 * comparte con el paso Cobro; la verdad del cliente/carrito la posee el padre
 * (POS) vía `customerSelected` → `onPaymentCustomerSelected`.
 *
 * Los 3 modales viejos siguen vivos; este shell no borra nada.
 */
import { PosScheduledOrderPickerComponent } from '../pos-scheduled-order-picker/pos-scheduled-order-picker.component';
import { PosScheduledOrderService } from '../../services/pos-scheduled-order.service';
import { PosSaleReplacementService } from '../../services/pos-sale-replacement.service';
import { PosSellerCodeService } from '../../services/pos-seller-code.service';
import { PosSellerCodeFieldComponent } from '../pos-seller-code-field/pos-seller-code-field.component';
import { FiscalModuleNoticeComponent } from '../../../../../../shared/components/fiscal-module-notice/fiscal-module-notice.component';
import { panelClock } from '../../../../../../shared/utils/panel-reading.util';

/**
 * Window after an auto-advance in which clicks on the section it just
 * opened are dropped: the tail of a double click on the option that advanced.
 */
const AUTO_ADVANCE_CLICK_GUARD_MS = 400;

/**
 * Time the Cobro section must have been on screen, after the panel moved there
 * by itself, before a footer button or Enter may register the sale: the footer
 * turns «Continuar» into «Cobrar» in the same place, under the same finger.
 */
const AUTO_ADVANCE_REGISTER_HOLD_MS = 700;

/**
 * Rafael 15:46 — carga al abrir el cobro: el spinner solo aparece si los datos
 * tardan más que esto (sin parpadeo cuando llegan rápido o ya estaban), y el
 * cuadro nunca retiene el contenido más allá del tope.
 */
const MAIN_SPINNER_DELAY_MS = 150;
const MAIN_REVEAL_MS = 220;
const MAIN_LOADER_MAX_MS = 10_000;

/** QUI-1255 — pista del pie mientras «Editar datos del cliente» sigue abierto. */
export const CUSTOMER_QUICK_EDIT_PENDING_HINT = 'Guarda o cancela la edición del cliente';

/** Fase del cuadro de carga de la columna principal del cobro. */
export type CheckoutMainGate = 'idle' | 'waiting' | 'spinner' | 'reveal' | 'ready';

@Component({
  selector: 'app-pos-checkout-shell',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ModalComponent,
    IconComponent,
    CurrencyPipe,
    PosCustomerSelectorComponent,
    PosCustomerQuickEditComponent,
    PosEntregaStepComponent,
    PosSellerCodeFieldComponent,
    PosPaymentStepComponent,
    PosShippingStepComponent,
    NgTemplateOutlet,
    RoomChargeModalComponent,
    PosHolderWarningComponent,
    PosWithholdingCertificateNoticeComponent,
    PosScheduledOrderPickerComponent,
    FiscalModuleNoticeComponent,
    PosShippingQuoteNoticeComponent,
    SpinnerComponent,
    StationDepositLegendComponent,
  ],
  templateUrl: './pos-checkout-shell.component.html',
  styleUrl: './pos-checkout-shell.component.scss',
})
export class PosCheckoutShellComponent {
  // ── Inputs ────────────────────────────────────────────────────────────────
  readonly isOpen = input<boolean>(false);
  readonly cartState = input<CartState | null>(null);
  /**
   * Preselección del tipo de entrega al abrir el modal ('mesa' | 'llevar' | 'enviar').
   * Se aplica una sola vez en la transición isOpen false→true (preserva QUI-482).
   */
  readonly initialEntrega = input<EntregaChoice>('llevar');
  /**
   * QUI-1224 — datos que el cajero ya eligió en el encabezado de la orden (POS en
   * tabla). `null` = no eligió nada: el cobro abre como siempre.
   */
  readonly headerEntrega = input<EntregaChoice | null>(null);
  readonly headerPaymentMethodId = input<string | null>(null);
  /** El encabezado es dueño del código de vendedor: iniciar el cobro no lo borra. */
  readonly keepSellerCode = input(false);
  readonly isRestaurantWithPrepared = input<boolean>(false);
  readonly tableId = input<number | null>(null);
  readonly paymentMethods = input<PaymentMethod[] | null>(null);
  readonly isProcessing = input<boolean>(false);
  /**
   * CP-POS-MODAL-SCOPE-001 / Phase A.1 — drives stepper, footer CTAs and
   * handler routing. `create-draft` shows only the Cliente step + Guardar;
   * `edit` shows Cliente+Cobro with Actualizar+Cobrar; `create-payment`
   * shows Cliente+Cobro with only Cobrar. Defaults to `create-draft` so
   * the legacy flow keeps working for any caller that forgets to bind it.
   */
  readonly mode = input<'create-draft' | 'edit' | 'create-payment'>(
    'create-draft',
  );

  /**
   * CP-POS-MODAL-SCOPE-001 / Phase F.10 — the effective mode the shell acts
   * on. When the post-edit transition is active (parent sent `mode='edit'`
   * and the cashier successfully PUT /editor'd), this returns
   * `'create-payment'` so the primary CTA relabels to "Cobrar" and
   * onPrimaryConfirm routes through the collector (POST flow/pay). All
   * routing logic reads this instead of `mode()` directly.
   *
   * QUI-1435 — si después de «Actualizar» la orden vuelve a tener cambios sin
   * guardar (otro cliente, el cupón que se cayó…), vuelve a pedir «Actualizar».
   */
  readonly effectiveMode = computed<'create-draft' | 'edit' | 'create-payment'>(
    () =>
      this.postEditPaymentMode() && !this.orderChangedAfterUpdate()
        ? 'create-payment'
        : this.mode(),
  );
  private readonly orderChangedAfterUpdate = computed<boolean>(() => {
    const cart = this.cartState();
    return (
      this.postEditPaymentMode() &&
      cart?.linkedOrderId != null &&
      cart.hasUnsavedChanges === true
    );
  });
  /** Set when `mode='edit'`; identifies the order being updated. */
  readonly editingOrderId = input<number | null>(null);

  // ── Outputs ───────────────────────────────────────────────────────────────
  readonly isOpenChange = output<boolean>();
  readonly closed = output<void>();
  /** Re-emits the paymentData produced by the Cobro step (step.paymentCompleted). */
  readonly checkoutCompleted = output<any>();
  /** Re-emits the shippingData produced by the Envío step (delivery flow). */
  readonly shippingCompleted = output<any>();
  readonly requestCustomer = output<void>();
  readonly customerSelected = output<PosCustomer>();
  /**
   * QUI-1255 — el cajero guardó «Editar» sobre el cliente en curso: actualiza el
   * cliente del carrito sin reiniciar el checkout ni cambiar el paso actual.
   */
  readonly customerUpdated = output<PosCustomer>();
  /**
   * QUI-1255 — guardado parcial: los datos principales quedaron en la base y la
   * dirección de facturación no. El padre refresca la venta igual, pero sin el
   * aviso de éxito: el formulario sigue abierto explicando qué faltó.
   */
  readonly customerPartiallyUpdated = output<PosCustomer>();
  /** CP-pos-customer-stale (F-006) — el cajero quitó el cliente: el padre debe desvincular el carro. */
  readonly customerCleared = output<void>();
  readonly tableSessionOpened = output<OpenTableSessionResult>();
  /** Emitted when a draft order has been persisted (and KDS fired if applicable). */
  readonly draftSaved = output<PosOrderCreateResult>();
  /**
   * CP-POS-MODAL-SCOPE-001 / Phase A.3 — emitted when `mode='edit'` and the
   * order is updated via PUT /editor. Payload is the fresh Order returned by
   * the backend. The parent should refresh `readyToPayOrder`, `editingOrder`
   * and `cartState` so the cashier can immediately Cobrar on the updated
   * order without leaving the POS.
   */
  readonly editorUpdated = output<any>();
  /**
   * S5 — «Editar reserva»: the booking is scheduled outside the checkout, so the
   * shell only names the cart line and the POS opens the existing scheduler.
   */
  readonly editReservation = output<CartItem>();

  private readonly currencyService = inject(CurrencyFormatService);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly authFacade = inject(AuthFacade);
  private readonly menuFilter = inject(MenuFilterService);
  private readonly cartService = inject(PosCartService);
  private readonly paymentService = inject(PosPaymentService);
  private readonly scheduledOrders = inject(PosScheduledOrderService);
  private readonly sellerCode = inject(PosSellerCodeService);
  private readonly saleReplacement = inject(PosSaleReplacementService);
  private readonly integration = inject(PosRestaurantIntegrationService);
  private readonly kitchenTicketPrint = inject(KitchenTicketPrintService);
  // CP-POS-MODAL-SCOPE-001 / Phase A.2 — orderService for PUT /editor
  // (mode='edit') and for any future order-level operations.
  private readonly ordersService = inject(StoreOrdersService);
  private readonly toastService = inject(ToastService);
  // QUI-576 — certificado del cliente agente retenedor, subido tras la venta.
  private readonly withholdingCertificate = inject(PosWithholdingCertificateService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject(ElementRef<HTMLElement>);
  private readonly injector = inject(Injector);
  private readonly posShipping = inject(PosShippingService);
  private readonly router = inject(Router);

  // ── Child references ────────────────────────────────────────────────────
  protected readonly entregaStep = viewChild(PosEntregaStepComponent);
  protected readonly paymentStep = viewChild(PosPaymentStepComponent);
  protected readonly shippingStep = viewChild(PosShippingStepComponent);
  /**
   * Cliente step hosts the 2-option selector (Buscar 3 compact / Crear) without invasive scroll.
   * Shell passes [searchLimit]="3" and keeps container overflow:visible (see .cliente-section--no-scroll).
   * attemptNextStep delegates to resolveIfNeeded() which works from either tab via unified find-or-create.
   */
  private readonly customerSelector = viewChild(PosCustomerSelectorComponent);
  private readonly customerQuickEditForm =
    viewChild<PosCustomerQuickEditComponent>('customerQuickEditForm');

  // ── Entrega / Intent state (owned by shell) ──────────────────────────────
  /**
   * Elección de entrega gobernada por el paso Entrega: 'mesa' | 'llevar' | 'enviar'.
   * Se inicializa con initialEntrega() al abrir el modal.
   */
  readonly entregaChoice = signal<EntregaChoice>('llevar');

  /**
   * F-FLETE — ¿el cajero cambió el carril de entrega EN ESTA apertura?
   *
   * `entregaChoice` no distingue "el wizard arrancó aquí porque la orden era
   * así" de "el cajero lo movió". Esa diferencia es la que decide si el PUT
   * /editor puede tocar el envío de una orden existente.
   *
   * NO alcanza con marcarlo en {@link onEntregaChoiceChange}: el paso Entrega
   * está enlazado con `[(choice)]="entregaChoice"` (model two-way), así que el
   * click del cajero escribe la señal DIRECTAMENTE sin pasar por ningún
   * handler. La detección vive en el effect de abajo, que compara contra
   * {@link seededEntrega} (el valor que el propio shell sembró al abrir).
   */
  private readonly entregaTouched = signal<boolean>(false);

  /**
   * Último valor de `entregaChoice` escrito por el PROPIO shell (semilla de
   * apertura o reset), para poder distinguirlo de una escritura del cajero.
   */
  private seededEntrega: EntregaChoice | null = null;

  /**
   * Intención efectiva derivada directamente de entregaChoice:
   * 'enviar' → 'delivery', 'llevar' | 'mesa' → 'pickup'.
   * Fuente ÚNICA de verdad para todo el shell y sus componentes hijos.
   */
  readonly effectiveIntent = computed<CheckoutIntent>(() =>
    this.entregaChoice() === 'enviar' ? 'delivery' : 'pickup',
  );

  /** Incrementado al hacer flip entre pickup y delivery para resetear el collector */
  readonly paymentResetKey = signal<number>(0);

  // ── pos-envio-flujo · paso único «Pedido» ─────────────────────────────────
  /**
   * Venta inmediata, venta con pedido programado y borrador: tipo de pedido +
   * método de envío en un solo paso, con el cliente y la dirección del
   * domicilio debajo; sin paso Envío. ADENDA-3: el programado usa el mismo
   * camino (día y franja también en «Pedido»). La edición de orden del POS
   * (deprecada, §9) y la reserva conservan su flujo.
   */
  readonly unifiedFlow = computed<boolean>(
    () => this.effectiveMode() !== 'edit' && !this.isReservation(),
  );
  /** Métodos de envío de la tienda para la lista de «Pedido» (carga única). */
  readonly pedidoShippingMethods = signal<PosShippingMethod[]>([]);
  private pedidoMethodsRequested = false;
  /** P1-4 — carga de esos métodos: cargando, listos o fallida (con reintento). */
  readonly pedidoMethodsStatus = signal<PedidoMethodsStatus>('loading');
  /**
   * Rafael 15:46 — datos que la columna principal necesita para pintar sus
   * opciones al abrir: los métodos de envío de «Pedido» y los métodos de pago
   * (el paso Cobro los autocarga). Una carga fallida cuenta como resuelta: se
   * muestra su aviso con «Reintentar».
   */
  readonly mainDataLoading = computed<boolean>(
    () =>
      (this.unifiedFlow() && this.pedidoMethodsStatus() === 'loading') ||
      (this.paymentStep()?.awaitingDefaultMethod() ?? false),
  );
  /**
   * Fase del cuadro de carga: `waiting` reserva el alto sin spinner (primeros
   * 150 ms), `spinner` lo muestra, `reveal` es la entrada suave y `ready` el
   * estado normal. Solo la primera carga de cada apertura pasa por el cuadro;
   * un «Reintentar» posterior usa su propio aviso dentro del paso.
   */
  readonly mainGate = signal<CheckoutMainGate>('idle');
  /** La columna principal muestra el cuadro de carga en vez de las secciones. */
  readonly mainLoading = computed<boolean>(() => {
    const gate = this.mainGate();
    if (gate === 'waiting' || gate === 'spinner') return true;
    return gate === 'idle' && this.isOpen() && this.mainDataLoading();
  });
  private mainSpinnerTimer: ReturnType<typeof setTimeout> | null = null;
  private mainRevealTimer: ReturnType<typeof setTimeout> | null = null;
  private mainLoaderMaxTimer: ReturnType<typeof setTimeout> | null = null;
  /** Método elegido con un clic en «Pedido» (null = ninguno todavía). */
  readonly pickedMethodId = signal<number | null>(null);
  /**
   * Método marcado en la lista: el del clic (se marca en el acto, aunque el
   * motor lo reciba en la siguiente detección) o, sin clic, el del motor
   * (borrador hidratado).
   */
  readonly pedidoMethodId = computed<number | null>(
    () => this.pickedMethodId() ?? this.shippingStep()?.selectedShippingMethod?.()?.id ?? null,
  );
  /** Estado [C]: el cajero pulsó «Cambiar dirección» o «Corregir dirección». */
  readonly deliveryDetailsOpen = signal<boolean>(false);
  /** El cajero intentó cobrar con el envío sin resolver: resalta el aviso. */
  readonly shippingNoticeFlash = signal<boolean>(false);
  private shippingNoticeFlashTimer: ReturnType<typeof setTimeout> | null = null;


  /**
   * Flash flag for the Cliente sub-step: forces the "selecciona un cliente"
   * hint when the operator tries to leave the Cliente selector without having
   * picked a customer. Cleared once a customer is chosen or on sub-step change.
   */
  readonly showCustomerError = signal<boolean>(false);

  /** Delivery flows must capture a shipping address in the Cliente step. */
  readonly requiresAddress = computed<boolean>(
    () => this.effectiveIntent() === 'delivery',
  );

  /**
   * QUI-1001: scheduled orders follow their industry rule (`orders_scheduled`,
   * restaurant only) through the same helper as the sidebar; hidden elsewhere.
   */
  readonly scheduledOrdersAvailable = computed<boolean>(() =>
    this.menuFilter.industryAllowsModule('orders_scheduled'),
  );

  /**
   * Pedido programado activo (paso Pedido). R1: es un dato más del paso; el
   * tipo de pedido (para llevar o domicilio) se sigue eligiendo ahí y decide
   * los pasos como en una venta inmediata (ADENDA-3: mismo flujo unificado,
   * con día y franja en «Pedido»); el cliente es obligatorio. Nunca en
   * borradores: el agendamiento viaja en el pago.
   */
  readonly scheduledActive = computed<boolean>(
    () =>
      this.effectiveMode() !== 'create-draft' &&
      this.scheduledOrders.active() &&
      !this.serviceReservationSale(),
  );

  /**
   * Una reserva de servicio no es un pedido programado (regla de Rafael): con
   * ella el selector no se ofrece y una programación que haya quedado activa
   * se descarta (ver el efecto en el constructor).
   */
  readonly serviceReservationSale = computed<boolean>(() =>
    isServiceReservationSale(this.cartState()),
  );

  /**
   * Nombre del método de envío elegido en el paso Envío, para el resumen del
   * pedido programado. Solo lo usa la edición de orden del POS (deprecada).
   */
  readonly scheduledMethodName = computed<string | null>(
    () => this.shippingStep()?.selectedShippingMethod?.()?.name ?? null,
  );

  /**
   * La dirección del domicilio se captura junto al cliente (paso Cliente),
   * salvo en pedido programado: ahí el domicilio se elige un paso después y el
   * paso Envío captura Método → Dirección → Costo por sí mismo.
   */
  readonly addressInCliente = computed<boolean>(
    () => this.requiresAddress() && !this.scheduledActive() && !this.unifiedFlow(),
  );

  /** pos-envio-flujo — envío del flujo unificado (cliente/dirección en «Pedido»). */
  readonly unifiedDelivery = computed<boolean>(
    () => this.unifiedFlow() && this.effectiveIntent() === 'delivery',
  );

  /** Sección donde vive el envío: «Pedido» (unificado) o «Envío». */
  private shippingSectionKey(): string {
    return this.unifiedDelivery() ? 'entrega' : 'envio';
  }

  /**
   * Quién recibe el domicilio quedó resuelto en «Pedido»: cliente registrado
   * o alias escrito (la venta anónima no aplica a un envío).
   */
  readonly pedidoIdentityResolved = computed<boolean>(() => {
    if (this.saleMode() === 'alias') return !!this.customerAlias().trim();
    return !!this.cartState()?.customer;
  });

  /** Estado [C]: lista de sedes/formulario visible (o la dirección falta). */
  readonly showPedidoDeliveryDetails = computed<boolean>(() => {
    const ship = this.shippingStep();
    if (!ship || !ship.requiresAddress()) return false;
    // Sin dirección guardada elegida (cliente sin sedes, alias o «Usar otra
    // dirección») el formulario se queda a la vista mientras se escribe.
    return this.deliveryDetailsOpen() || ship.addressEditing() || ship.addressId() == null ||
      !ship.deliveryDetailsComplete();
  });

  /** Estado [B]: «Rafael Martínez · Tienda La Fortuna · Cra 7 # 12-30». */
  readonly pedidoCustomerLine = computed<string>(() => {
    const ship = this.shippingStep();
    const address = ship?.requiresAddress() ? ship.addressSummary() : '';
    if (this.saleMode() === 'alias') {
      return [`Alias · ${this.customerAlias().trim()}`, address].filter(Boolean).join(' · ');
    }
    const c = this.cartState()?.customer;
    if (!c) return '';
    // Rafael 15:21 (4): la dirección en uso va con su etiqueta («Casa ·
    // Carrera 35…»); sin etiqueta, la de la sede elegida o nada (como antes).
    const addressId = address ? ship?.addressId() : null;
    const addressLabel =
      addressId != null ? c.addresses?.find((a) => a.id === addressId)?.label?.trim() : '';
    const place = addressLabel || preferredEstablishment(c)?.label?.trim() || '';
    return [customerDisplayName(c, 'Cliente sin nombre'), place, address].filter(Boolean).join(' · ');
  });

  /**
   * Hotfix pos-direccion-cliente (P2): solo quien tiene
   * `store:pos:shipping_price_override` ve los controles de precio de envío a
   * mano (el backend también lo exige).
   */
  readonly canOverrideShippingPrice = computed<boolean>(() =>
    this.hasPermissions('store:pos:shipping_price_override'),
  );

  /**
   * QUI-1255 — permiso real del endpoint `PATCH /store/customers/:id/quick-edit`.
   * Sin `store:customers:update` (p. ej. cajero), «Editar» se oculta y solo
   * queda «Cambiar».
   */
  readonly canEditCustomers = computed<boolean>(() =>
    this.hasPermissions('store:customers:update'),
  );

  /**
   * QUI-1255 — la dirección de facturación se guarda por `/store/addresses`
   * (crear o actualizar). Sin ambos permisos el editor no ofrece ese
   * desplegable: guardar daría 403 con los datos principales ya escritos.
   */
  readonly canEditCustomerBillingAddress = computed<boolean>(() =>
    this.hasPermissions('store:addresses:create', 'store:addresses:update'),
  );

  /** `super_admin` pasa siempre; el resto necesita todos los permisos pedidos. */
  private hasPermissions(...required: string[]): boolean {
    const permissions = this.authFacade.userPermissions?.() ?? [];
    const roles = this.authFacade.userRoles?.() ?? [];
    if (roles.includes('super_admin') || roles.includes('SUPER_ADMIN')) return true;
    return required.every((name) => permissions.includes(name));
  }

  /**
   * QUI-1255 — «Editar» en la fila Cliente hecha solo aplica a un cliente
   * registrado editable: se oculta en venta anónima, en Alias, en el registro
   * compartido «Consumidor final» (222222222222) y si falta `store:customers:update`.
   */
  readonly canQuickEditCurrentCustomer = computed<boolean>(() => {
    if (this.isAnonymousSale() || this.saleMode() === 'alias') return false;
    const customer = this.cartState()?.customer;
    if (!customer?.id) return false;
    if (isSharedFinalConsumerCustomer(customer)) return false;
    return this.canEditCustomers();
  });

  /** QUI-1255 — cliente cuya edición pidió el cajero con «Editar»; `null` = ninguna. */
  private readonly quickEditCustomerId = signal<number | null>(null);

  /**
   * QUI-1255 — «Editar datos del cliente» está EN PANTALLA. La plantilla y todos
   * los candados (cobro, borrador, «Editar» de otras secciones, teclado) leen
   * esto y no la petición: cerrar el checkout conserva el estado (QUI-482), y al
   * volver la venta puede no tener cliente, tener otro o abrir en otra sección.
   * Un candado sin formulario a la vista dejaría la venta sin poder cobrarse.
   */
  readonly customerQuickEditOpen = computed<boolean>(() => {
    const id = this.quickEditCustomerId();
    return (
      id != null &&
      this.cartState()?.customer?.id === id &&
      this.canQuickEditCurrentCustomer() &&
      this.panelSections().some((sec) => sec.key === 'cliente' && sec.state === 'done')
    );
  });

  /**
   * QUI-1255 — detalle compacto en la fila Cliente hecha (documento, teléfono,
   * correo) para que cualquier cambio guardado se vea al instante en la venta.
   */
  readonly clienteRowMeta = computed<string>(() => {
    if (this.isAnonymousSale() || this.saleMode() === 'alias') return '';
    const c = this.cartState()?.customer;
    if (!c) return '';
    const doc = c.document_number
      ? `${c.document_type || 'Doc'} ${c.document_number}`
      : '';
    const phone = c.phone?.trim() ?? '';
    const email = c.email?.trim() ?? '';
    return [doc, phone, email].filter(Boolean).join(' · ');
  });

  /**
   * QUI-1255 — sello de revisión del cliente actual (ms de `updated_at`) para
   * re-validar `app-pos-holder-warning` cuando se edita el mismo cliente.
   */
  readonly cartCustomerRevision = computed<number>(() => {
    const updatedAt = this.cartState()?.customer?.updated_at;
    return updatedAt ? new Date(updatedAt).getTime() || 0 : 0;
  });

  /** Texto del envío bajo la línea del cliente y en el Resumen. */
  readonly shippingStatusText = computed<string | null>(() => {
    if (!this.unifiedDelivery()) return null;
    const ship = this.shippingStep();
    if (!ship) return null;
    if (ship.quoteResolving()) return 'Calculando…';
    if (ship.quoteFailure()) return 'Por definir';
    if (ship.manualCostOverride() || ship.shippingRateId() != null) return null;
    return ship.requiresAddress() && !ship.deliveryDetailsComplete() ? 'Por definir' : null;
  });

  /**
   * ADENDA-3 §11 — la tarifa de la tienda aplicada cobra $0 (método gratis o
   * zona en cero): el Resumen y la línea de «Pedido» dicen «Envío gratis» en
   * vez de «$0». Un precio puesto a mano en $0 no cuenta (lo decidió el cajero).
   */
  readonly freeShipping = computed<boolean>(
    () => this.unifiedDelivery() && this.shippingStatusText() == null &&
      !!this.shippingStep()?.isFreeConfiguredRate(),
  );

  /**
   * El envío no se pudo calcular y no hay precio a mano, o se pulsó «Poner
   * precio a mano» y todavía no se escribió el valor (P2-2): bloquea el cobro.
   */
  readonly shippingBlocksCharge = computed<boolean>(() => {
    if (!this.unifiedDelivery()) return false;
    const ship = this.shippingStep();
    if (!ship) return false;
    if (ship.quoteFailure()) return true;
    return ship.manualCostOverride() && ship.shippingRateId() == null &&
      ship.manualPriceAwaitingValue();
  });

  /**
   * Rafael 15:56 — el envío se está calculando (ubicando la dirección o
   * pidiendo la tarifa): «Cobro» muestra «Calculando envío…» en vez del aviso
   * de error, y el cobro espera la respuesta.
   */
  readonly shippingResolving = computed<boolean>(() => {
    if (!this.unifiedDelivery()) return false;
    const ship = this.shippingStep();
    return !!ship && !ship.manualCostOverride() && ship.quoteResolving();
  });

  /** Aviso en «Cobro»: fallo de cotización o precio a mano sin tarifa. */
  readonly showShippingNotice = computed<boolean>(() => {
    if (!this.unifiedDelivery()) return false;
    const ship = this.shippingStep();
    if (!ship) return false;
    return !!ship.quoteFailure() || (ship.manualCostOverride() && ship.shippingRateId() == null);
  });

  /**
   * Phase D.2 / ADR-1 — "toda venta lleva cliente": el ajuste canónico es
   * `settings.checkout.require_customer_data`, NO `pos.allow_anonymous_sales`.
   * El primero es la política de checkout (alta en la jerarquía de settings);
   * el segundo es un eje operativo del cashier. Mezclarlos producía órdenes
   * huérfanas porque `allow_anonymous_sales=false` bloqueaba el flujo sin
   * marcar la obligatoriedad del cliente en el editor.
   *
   * QUI-audit-round-1: la rama `effectiveIntent() === 'pickup'` que vivía aquí
   * era POLLUTION — pickup NO fuerza cliente por sí solo; la obligatoriedad
   * viene de la política o de la dirección de envío. Se separan los dos
   * motivos en sendos computed para que el template componga.
   *
   * Lazy-eval: `customerRequired` se declara más abajo, pero este computed solo
   * corre al leerse (ya inicializado).
   */
  readonly customerRequiredByPolicy = computed<boolean>(
    () => this.checkoutRequireCustomerData(),
  );

  /**
   * El domicilio requiere identidad: cliente registrado o alias. La dirección
   * con alias se guarda como fila sin usuario y snapshot en la orden (ADR-05).
   */
  readonly customerRequiredByAddress = computed<boolean>(
    () =>
      this.scheduledActive() ||
      this.isReservation() ||
      (this.requiresAddress() && this.saleMode() !== 'alias'),
  );

  /**
   * Composición que alimenta templates y guards que sólo necesitan "se requiere
   * cliente" sin importar el motivo. Cero rama pickup solapada.
   *
   * Round 8 — el POS-side flag `pos.allow_anonymous_sales` es escape hatch:
   * aunque la política exija cliente, el cashier puede vender sin él desde el
   * POS. Por tanto "obligatorio" sólo cuando la política lo exige Y el POS
   * no tiene la ventana abierta. La dirección de envío sigue exigiendo
   * identidad siempre; el alias permitido satisface la política sin ficha CRM.
   */
  readonly customerRequired = computed<boolean>(
    () =>
      (this.customerRequiredByPolicy() && !this.allowAnonymousSales() && this.saleMode() !== 'alias') ||
      this.customerRequiredByAddress(),
  );

  /**
   * El paso Cliente no se puede abandonar sin cliente, por cualquiera de sus dos
   * razones: hay envío (la dirección lo exige) o la tienda prohíbe ventas
   * anónimas ({@link customerRequiredByPolicy}) sin el escape hatch POS abierto.
   * Alimenta el badge "Obligatorio" y el aviso inline del panel Cliente.
   */
  readonly customerMandatory = computed<boolean>(
    () =>
      this.customerRequiredByAddress() ||
      (this.customerRequiredByPolicy() &&
        !this.allowAnonymousSales() &&
        // QUI-737 (B.4) — el modo alias existe para NO pedir un cliente
        // completo; si la tienda lo permite, "Obligatorio" no debe encenderse
        // solo por la política (que el alias no necesita).
        !this.allowAliasSales()),
  );

  /**
   * Copy del aviso inline cuando falta el cliente. Existe para que el template
   * tenga UN solo bloque de mensaje para las dos razones de obligatoriedad: el
   * texto cambia, el markup no.
   */
  readonly customerErrorMessage = computed<string>(() =>
    this.scheduledActive()
      ? 'El pedido programado necesita un cliente para saber a quién entregar y a quién recordar.'
      : this.isReservation()
      ? 'Una reserva siempre lleva un cliente: selecciónalo o créalo para continuar.'
      : this.requiresAddress()
      ? 'Indica un cliente o un nombre de referencia para continuar con el envío.'
      : 'Selecciona o crea un cliente para continuar.',
  );



  // ── Stepper state ──────────────────────────────────────────────────────
  readonly currentStep = signal(0);

  /**
   * QUI-535 — mesa que el cobro debe materializar. Fuente ÚNICA de la mesa del
   * checkout: cuando el paso Entrega está montado y en modo mesa manda él (respeta
   * la elección del operador y devuelve null en "Para llevar" / "Enviar");
   * si no, cae a la mesa residual del padre. El backend abre/reusa y cierra la sesión
   * de esa mesa dentro de la transacción del pago (`table_id`).
   */
  readonly checkoutTableId = computed<number | null>(() => {
    // Un domicilio NUNCA ocupa mesa.
    if (this.effectiveIntent() === 'delivery') return null;
    return this.entregaStep()?.checkoutTableId() ?? this.tableId();
  });

  /**
   * Sesión de mesa PREEXISTENTE contra la cual cobrar (abierta desde el módulo
   * de mesas o por el QR del comensal). Solo se envía cuando la sesión cacheada
   * pertenece a la mesa que se está cobrando: así nunca se cobra la cuenta de una
   * mesa distinta a la que ve el operador. Cuando es null y hay
   * {@link checkoutTableId}, el backend abre la sesión él mismo.
   */
  readonly checkoutSessionId = computed<number | null>(() => {
    const tableId = this.checkoutTableId();
    if (tableId == null) return null;
    const session = this.integration.currentTableSession();
    if (!session || session.table_id !== tableId) return null;
    // La mesa se volvió a elegir y esa cuenta ya no era la suya.
    if (session.id === this.entregaStep()?.staleSessionId?.()) return null;
    return session.id ?? null;
  });

  /** QUI-1284 — orden ya guardada que se cobra: muestra su vendedor. */
  readonly sellerOrderId = computed<number | null>(
    () =>
      this.editingOrderId() ??
      this.cartState()?.linkedOrderId ??
      (this.checkoutSessionId() != null
        ? (this.integration.currentTableSession()?.order_id ?? null)
        : null) ??
      // QUI-1341 — la venta nueva conserva al vendedor de la que reemplaza; una
      // cuenta de mesa abierta conserva el suyo.
      this.saleReplacement.replacedIdFor(this.cartState()),
  );
  /** Una cuenta de mesa abierta por el comensal no tiene vendedor: se pide el código. */
  readonly askSellerWithoutOwner = computed<boolean>(
    () =>
      (this.checkoutSessionId() != null || this.saleReplacement.matches(this.cartState())) &&
      this.editingOrderId() == null &&
      this.cartState()?.linkedOrderId == null,
  );

  /**
   * POS 'Para llevar' a nivel de orden.
   */
  readonly isTakeawayOrder = computed<boolean>(
    () => this.entregaChoice() === 'llevar',
  );

  /**
   * Tipo de entrega para persistencia de la orden al pagar.
   * Si la entrega es 'mesa' o hay mesa/sesión asignada, es 'dine_in'.
   */
  readonly deliveryTypeForPayment = computed<string>(() => {
    if (
      this.entregaChoice() === 'mesa' ||
      this.checkoutTableId() != null ||
      this.checkoutSessionId() != null
    ) {
      return 'dine_in';
    }
    if (this.entregaChoice() === 'enviar') {
      return 'home_delivery';
    }
    return 'direct_delivery';
  });

  /**
   * Orden dinámico de pasos.
   * Entrega SIEMPRE va primero (Paso 0).
   * Si entregaChoice es 'enviar', se inserta dinámicamente el paso 'Envío'.
   */
  readonly steps = computed<StepsLineItem[]>(() => {
    if (this.unifiedFlow()) {
      return this.effectiveMode() === 'create-draft'
        ? [{ label: 'Pedido' }, { label: 'Cliente' }]
        : [{ label: 'Pedido' }, { label: 'Cliente' }, { label: 'Cobro' }];
    }
    if (this.effectiveMode() === 'create-draft') {
      if (this.entregaChoice() === 'enviar') {
        return [{ label: 'Pedido' }, { label: 'Cliente' }, { label: 'Envío' }];
      }
      return [{ label: 'Pedido' }, { label: 'Cliente' }];
    }
    if (this.entregaChoice() === 'enviar') {
      return [
        { label: 'Pedido' },
        { label: 'Cliente' },
        { label: 'Envío' },
        { label: 'Cobro' },
      ];
    }
    return [{ label: 'Pedido' }, { label: 'Cliente' }, { label: 'Cobro' }];
  });

  /** Parallel key array (same order/length as {@link steps}) used to render the
   *  active body and gate which step components mount. */
  readonly stepKeys = computed<string[]>(() => {
    // pos-envio-flujo — sin paso Envío: método, cliente y dirección en «Pedido».
    if (this.unifiedFlow()) {
      return this.effectiveMode() === 'create-draft'
        ? ['entrega', 'cliente']
        : ['entrega', 'cliente', 'cobro'];
    }
    if (this.effectiveMode() === 'create-draft') {
      if (this.entregaChoice() === 'enviar') {
        return ['entrega', 'cliente', 'envio'];
      }
      return ['entrega', 'cliente'];
    }
    if (this.entregaChoice() === 'enviar') {
      return ['entrega', 'cliente', 'envio', 'cobro'];
    }
    return ['entrega', 'cliente', 'cobro'];
  });

  readonly currentStepKey = computed<string>(
    () => this.stepKeys()[this.currentStep()] ?? '',
  );

  readonly isFirstStep = computed<boolean>(() => this.currentStep() === 0);
  readonly isLastStep = computed<boolean>(
    () => this.currentStep() === this.stepKeys().length - 1,
  );

  /**
   * Barras de progreso (móvil, estilo Pencil): un item por paso con su estado
   * (done | active | todo). Reemplaza los círculos numerados de `app-steps-line`
   * en <767px; en desktop se sigue usando `app-steps-line`.
   */
  readonly progressBars = computed<{ label: string; done: boolean; active: boolean }[]>(() => {
    const cur = this.currentStep();
    return this.steps().map((s, i) => ({
      label: s.label ?? '',
      done: i < cur,
      active: i === cur,
    }));
  });

  /**
   * Subtítulo dinámico del header (estilo Pencil: "<Paso> · <Sub-paso>"). Los
   * sub-pasos de Cliente/Envío se leen de los childs (señales públicas); Cobro
   * se distingue por modo. Lazy-eval: aunque referencie señales declaradas más
   * abajo, la función solo corre al leerse (ya inicializadas).
   */
  readonly stepSubtitle = computed<string>(() => {
    switch (this.currentStepKey()) {
      case 'entrega':
        return 'Pedido · Cómo lo recibirá';
      case 'cliente': {
        const sub = this.clienteSubSteps()[this.clienteSubStep()]?.label ?? 'Tipo';
        return `Cliente · ${sub}`;
      }
      case 'envio': {
        const ship = this.shippingStep();
        const subIndex = ship?.shipSubStep() ?? 0;
        const subSteps = ship?.shipSubSteps() ?? [];
        const label = subSteps[subIndex]?.label ?? 'Costo';
        return `Envío · ${label}`;
      }
      case 'cobro': {
        const pay = this.paymentStep();
        if (!pay) return 'Cobro';
        if (pay.mode() === 'credito') return 'Cobro · Crédito';
        // Forma de pago → Método → Monto (frames PyHka / a7mp1 / G0dg6). En el
        // sub-paso Forma se muestra "Forma de pago"; una vez elegido el método,
        // el subtítulo refleja su nombre (p. ej. "Cobro · Efectivo").
        if (pay.subStep() < pay.modoOffset()) return 'Cobro · Forma de pago';
        const method = pay.selectedMethodName();
        return method ? `Cobro · ${method}` : 'Cobro · Método de pago';
      }
      default:
        return 'Finalizar venta';
    }
  });

  /** The persisted freight remains visible before the child mounts or is edited. */
  readonly shippingCost = computed<number>(() => {
    const original = this.cartState()?.shippingContext;
    const child = this.shippingStep();
    if (original && !child?.hasShippingChanges()) {
      return Number(original.shippingCost ?? 0);
    }
    return child?.shippingCost() ?? 0;
  });

  /**
   * Amount the Cobro collector must charge on a delivery: cart + flete. Cobro is
   * the LAST delivery step, so the flete is already defined by the time we charge
   * (the monto is correct on first render — no longer depends on pay timing).
   */
  readonly deliveryAmount = computed<number | null>(() =>
    this.effectiveIntent() === 'delivery'
      ? (this.cartState()?.summary?.total || 0) + this.shippingCost()
      : null,
  );

  /** Display total includes the collector's resolved tip; deliveryAmount stays untipped. */
  readonly totalToPay = computed<number>(() => {
    const base = this.cartState()?.summary?.total || 0;
    const shipping = this.effectiveIntent() === 'delivery' ? this.shippingCost() : 0;
    return base + shipping + (this.paymentStep()?.tipAmount() ?? 0);
  });

  /**
   * QUI-576 — retención que el cliente agente retenedor practica sobre el
   * cobro de contado (la decide el paso de pago según modo y método).
   */
  readonly withholdingToCollect = computed<number>(
    () => this.paymentStep()?.withholdingToCollect() ?? 0,
  );

  /**
   * QUI-576 — retención sufrida que la VENTA lleva (preview del carrito), la
   * cobre neta o no: a crédito, contra entrega o con un método no directo el
   * backend también la persiste. Decide el aviso del certificado y si el
   * archivo se sube; {@link withholdingToCollect} sólo decide el neto.
   */
  readonly saleWithholding = computed<number>(() =>
    resolvePosSaleWithholding({
      withholding: this.cartState()?.summary?.withholdingAmount,
      isDraft: this.effectiveMode() === 'create-draft',
    }),
  );

  /** QUI-576 — lo que se cobra de verdad: total − retención sufrida. */
  readonly totalToCollect = computed<number>(() =>
    applyPosWithholding(this.totalToPay(), this.withholdingToCollect()),
  );

  // ── Sale mode (tri-state) + Anonymous ownership ─────────────────────────
  /**
   * QUI-737 (B.4) — tri-state de venta: `'anonymous'` (sin cliente), `'alias'`
   * (venta rápida identificada por alias, ej. "Mesa 5"), `'customer'` (cliente
   * real). Es la FUENTE de la verdad del modo; {@link isAnonymousSale} es
   * derivado. El booleano legado queda como computed para no romper los ~15
   * puntos de lectura, pero TODA escritura pasa por {@link saleMode}.
   */
  readonly saleMode = signal<'anonymous' | 'alias' | 'customer'>('customer');
  /**
   * Texto del alias de venta rápida (ej. "Mesa 5", "Juan del taller"). Solo
   * tiene sentido cuando {@link saleMode} === 'alias'. El payload envía
   * `customer_alias: alias || undefined` (nunca `''`).
   */
  readonly customerAlias = signal<string>('');

  readonly isAnonymousSale = computed(() => this.saleMode() === 'anonymous');
  readonly userOverrideAnonymous = signal<boolean | null>(null);
  /**
   * E2E D2 / P1-B r2 — venta tal como estaba antes de que el pedido programado
   * (o la reserva) obligara a elegir cliente: modo (consumidor final, alias o
   * cliente), alias escrito y la elección de venta anónima. `null` = no se
   * forzó nada. Se restaura completa al quitar la programación.
   */
  private saleBeforeForced: {
    mode: 'anonymous' | 'alias' | 'customer';
    alias: string;
    override: boolean | null;
  } | null = null;
  /** Guard: apply the config-driven anonymous default only on the first render. */
  private readonly anonymousDefaultSynced = signal(false);
  /**
   * CP-pos-checkout-enter-focus (step A.1) — previous `isOpen()` value for the
   * open-transition focus effect. Plain field (never read by the template, so
   * no signal needed); only written inside `untracked()`.
   */
  private wasOpen = false;
  private initializedFlowKey: string | null | undefined = undefined;
  private initializedTableId: number | null | undefined = undefined;
  private lastCartWasEmpty: boolean | null = null;
  /** Verdadero solo durante el avance que sigue a `resolveIfNeeded()` con éxito. */
  private customerResolvedPending = false;
  private emptyCartBoundary = false;

  /**
   * cod-auto-invoicing S4 — cliente de la venta para el aviso de titular del
   * paso Cobro: sin documento, la factura automática sale a Consumidor final y
   * el cajero lo puede confirmar ahí mismo, sin bloquear el cobro.
   */
  readonly cartCustomerId = computed<number | null>(() => {
    const id = this.cartState()?.customer?.id;
    return typeof id === 'number' && id > 0 ? id : null;
  });

  /** La venta sale con factura electrónica automática (misma regla que la confirmación POS). */
  readonly requiresElectronicInvoicing = computed<boolean>(() => {
    const areas = (this.authFacade.activeFiscalAreas() || []) as string[];
    if (!areas.includes('invoicing')) return false;
    return Boolean(this.settingsFacade.settings()?.invoicing?.pos?.auto_emit ?? false);
  });
  readonly allowAnonymousSales = computed(
    () => this.settingsFacade.pos()?.allow_anonymous_sales ?? false,
  );
  readonly anonymousSalesAsDefault = computed(
    () => this.settingsFacade.pos()?.anonymous_sales_as_default ?? false,
  );
  /**
   * QUI-737 (B.4) — alias opt-in. Leído del POS settings. NOTA: el tipo
   * `PosSettings` (core, fuera de scope) aún no declara estos campos, por eso
   * el cast; cuando se tipen, quitar el `(… as any)`.
   */
  readonly allowAliasSales = computed(
    () => (this.settingsFacade.pos() as any)?.allow_alias_sales ?? false,
  );
  readonly aliasSalesAsDefault = computed(
    () => (this.settingsFacade.pos() as any)?.alias_sales_as_default ?? false,
  );

  /**
   * Phase D.2 / ADR-1 — canonical customer-required source. Defaults to
   * `true` when the settings have not resolved yet: the BACKEND is
   * authoritative, but failing closed in the UI prevents a stale
   * "no customer required" preview while settings load. The backend rejects
   * the request anyway with `POS_CUSTOMER_REQUIRED_001` if the policy is
   * actually false and we let the cashier skip the step.
   */
  readonly checkoutRequireCustomerData = computed<boolean>(
    () => this.settingsFacade.checkout()?.require_customer_data ?? true,
  );

  /** Anonymous option is hidden when the collector is in credit mode.
   *  Round 3 MAJOR #4 — also hidden when the policy requires a customer
   *  (`settings.checkout.require_customer_data=true`): an anonymous sale is
   *  structurally incompatible with the policy, so the toggle is hidden
   *  rather than shown-then-rejected. The legacy `pos-order-create-modal`
   *  used to expose it anyway; the backend then returned 422 with
   *  `POS_CUSTOMER_REQUIRED_001`. */
  /**
   * Whether the "Venta Anónima" toggle is visible. Driven by the POS
   * flag `pos.allow_anonymous_sales` — that flag is the canonical source
   * for whether the cashier can sell without a customer at the POS. We
   * intentionally ignore `settings.checkout.require_customer_data` here
   * because that flag governs electronic invoicing (DIAN/factura
   * electrónica), not POS-terminal walk-in sales. The customer-required
   * gate still fires when the operator tries to save a draft via the
   * "Guardar" button (the POS-side flag is the policy for that path), so
   * both flags stay honored at their respective code paths.
   *
   * `paymentStep.mode === 'credito'` (installment/credit sale) still
   * requires a customer because the credit plan attaches to a person.
   */
  readonly canBeAnonymous = computed<boolean>(
    () =>
      this.allowAnonymousSales() &&
      !this.scheduledActive() &&
      !this.isReservation() &&
      this.paymentStep()?.mode() !== 'credito',
  );

  /**
   * QUI-737 (B.4) — whether the "Venta con nombre o referencia" option is
   * offered. Mirrors {@link canBeAnonymous}: alias needs `pos.allow_alias_sales`
   * AND is incompatible with a credit sale (fiarse a "Mesa 5" en crédito no
   * tiene sentido — el plan a crédito se ata a una persona). Delivery admite
   * alias: el backend crea la dirección huérfana desde el snapshot en la transacción POS.
   */
  readonly canBeAlias = computed<boolean>(
    () =>
      this.allowAliasSales() &&
      !this.scheduledActive() &&
      !this.isReservation() &&
      this.paymentStep()?.mode() !== 'credito',
  );

  /**
   * Delivery sales cannot be anonymous: they require a customer with a shipping
   * address. The "Venta Anónima" button stays VISIBLE but DISABLED in this case
   * (with an explanatory legend) — see the template.
   */
  readonly anonymousBlockedByDelivery = computed<boolean>(
    () => this.effectiveIntent() === 'delivery',
  );

  get customerDisplayName(): string {
    const customer = this.cartState()?.customer;
    if (!customer) return 'Seleccionar cliente';
    // Razón social primero (persona jurídica), luego nombre y apellido.
    return customerDisplayName(customer, 'Cliente sin nombre');
  }

  /** El cajero pidió cambiar el cliente: reabre el selector aunque ya haya uno. */
  readonly customerPickerOpen = signal(false);

  /** Detalle compacto del chip: documento (tipo + número) o, si no hay, teléfono. */
  readonly customerChipDetail = computed<string>(() => {
    const c = this.cartState()?.customer;
    if (!c) return '';
    const base = c.document_number
      ? `${c.document_type || 'Doc'} ${c.document_number}`
      : c.phone || '';
    // Establecimiento elegido en el buscador (línea por sede).
    const establishment = preferredEstablishment(c);
    const place = establishment?.label?.trim() || establishment?.address_line1?.trim();
    return [base, place].filter(Boolean).join(' · ');
  });

  // ── Cliente sub-wizard (presentación; espeja Cobro/Envío) ────────────────
  /** Sub-paso activo del paso Cliente: 0=Tipo · 1=Cliente · 2=Dirección. */
  readonly clienteSubStep = signal<number>(0);
  /**
   * Sub-pasos dinámicos del paso Cliente:
   *  - anónima                    → [Tipo]
   *  - alias                      → [Tipo, Alias]
   *  - con cliente                → [Tipo, Cliente]
   */
  readonly clienteSubSteps = computed<StepsLineItem[]>(() => {
    if (this.isAnonymousSale()) return [{ label: 'Tipo' }];
    // QUI-737 (B.4) — modo alias: sub-paso propio de captura del alias.
    if (this.saleMode() === 'alias') return [{ label: 'Tipo' }, { label: 'Alias' }];
    return [{ label: 'Tipo' }, { label: 'Cliente' }];
  });

  // ── Draft-order (Guardar borrador) submission state ──────────────────────
  readonly submittingDraft = signal(false);

  /**
   * CP-POS-MODAL-SCOPE-001 / Phase F.10 — `mode` is an `input()` (parent-driven)
   * so we cannot `set()` it. After a successful PUT /editor in mode='edit'
   * we want the same shell to switch into payment-collection mode (CTA
   * "Cobrar", POST flow/pay). This internal boolean mirrors the
   * `mode` input and overrides it for routing/label/autoExecute decisions
   * without forcing the parent to re-bind the input.
   */
  readonly postEditPaymentMode = signal<boolean>(false);

  /**
   * CP-POS-MODAL-SCOPE-001 / Phase F.10 — when `mode` flips from 'edit' to
   * 'create-payment' after a successful PUT /editor, the Cobro step mounts
   * and `autoExecute=true` would fire the collector immediately with no
   * payment method / amount selected (silent fail). Set this flag in the
   * mode-flip path so autoExecute waits for the cashier to actually pick a
   * method. Cleared the next time the shell opens in mode='create-payment'
   * from a fresh entry (reset by the constructor-effect on `mode` change).
   */
  readonly suppressAutoExecute = signal(false);

  // ── Mobile summary accordion (Resumen colapsable, solo <767px) ───────────
  /** Collapsed by default on mobile; the header chip covers the total. Has
   *  no visual effect on desktop — the CSS collapse rule only applies inside
   *  `@media (max-width: 767px)`, so the rail stays always-expanded there. */
  readonly summaryExpanded = signal<boolean>(false);

  toggleSummary(): void {
    this.summaryExpanded.update((v) => !v);
  }

  /** QUI-1080 — misma rama que el carrito: la línea se ve en su unidad ("300 g"). */
  isSaleUnitLine(item: CartItem): boolean {
    return isLineCapturedInSaleUnit(item);
  }

  /** "300 g" / "3 m": la cantidad tal como la capturó el cajero. */
  saleQuantityLabel(item: CartItem): string {
    return formatSaleQuantity(item);
  }

  /**
   * QUI-1080 — fila «Cantidad» del resumen. Solo presentación: una línea
   * medible (peso, longitud, volumen) cuenta 1 y las demás suman sus
   * unidades (300 g + 2 piezas = 3, no "302").
   * `summary.totalItems` no cambia.
   */
  readonly summaryQuantity = computed<number>(() =>
    countSummaryQuantity(this.cartState()?.items),
  );

  // ── Single panel (S1, S10): sections that organise themselves ────────────
  /** Last lane written by the reservation rule (not by the cashier). */
  private lastReservationLocation: 'home' | 'shop' | null = null;
  /**
   * True from opening until the cashier acts: while it holds, the panel lands on
   * the first section that still needs input (defaults make a quick sale open
   * straight on Cobro).
   */
  readonly autoAdvancePending = signal<boolean>(true);
  /**
   * Decisión de Rafael (rafael-bugs): al abrir el cobro de una venta nueva
   * nada viene elegido. «Pedido» y «Cliente» solo cuentan como respondidos
   * cuando el cajero elige (un clic, una flecha o un cliente); el carril y el
   * modo de venta sembrados siguen siendo datos internos, no una elección.
   */
  readonly entregaPicked = signal<boolean>(false);
  /** Chip «Programar» y su panel en el encabezado de «Pedido». */
  readonly scheduledZoneVisible = computed<boolean>(
    () =>
      this.scheduledOrdersAvailable() &&
      this.effectiveMode() !== 'create-draft' &&
      this.tableId() == null &&
      this.entregaChoice() !== 'mesa' &&
      !this.serviceReservationSale(),
  );
  readonly clientePicked = signal<boolean>(false);
  /**
   * AJUSTE 2 — el cajero eligió en «Cliente» a quién va el domicilio y
   * «Pedido» espera a que ese cliente llegue al carrito (asíncrono) para
   * revisar dirección y cotización; mientras tanto no se da por respondido.
   */
  private readonly deliveryIdentityPending = signal<boolean>(false);
  /**
   * Hotfix pos-direccion-cliente (H3): id del cliente que el cajero acaba de
   * elegir y que todavía no llegó al carrito. Mientras el carrito tenga otro,
   * «Pedido» no se da por respondido con los datos del cliente anterior.
   */
  private readonly pendingDeliveryCustomerId = signal<number | null>(null);
  /**
   * Hotfix pos-cliente — el cliente elegido/creado para el domicilio vuelve a
   * «Pedido»: en cuanto llega al carrito, si falta la dirección el foco va al
   * formulario de dirección (no a la lista de métodos).
   */
  private readonly deliveryAddressFocusPending = signal<boolean>(false);

  /**
   * Hotfix pos-cliente — venta a domicilio: el formulario de crear cliente
   * trae la dirección de entrega (opcional) para guardarla en el mismo paso.
   */
  readonly newCustomerDeliveryAddress = computed<boolean>(
    () => this.effectiveIntent() === 'delivery' && !(this.shippingStep()?.isPickupMethod() ?? false),
  );
  /** Único municipio que cubre la tienda: la ciudad de la dirección llega prellenada. */
  readonly newCustomerDeliveryLock = computed(
    () => this.shippingStep()?.addressScope()?.single_municipality ?? null,
  );
  /** Mapa y ubicación de la dirección solo si se cobra por distancia. */
  readonly newCustomerDeliveryRequiresLocation = computed<boolean>(() => {
    const ship = this.shippingStep();
    if (!ship) return true;
    return ship.selectedShippingMethod() ? ship.requiresMapPoint() : !ship.storeFixedRateOnly();
  });
  /** Cliente elegido por el cajero (o ya puesto en el carrito antes de cobrar). */
  readonly clienteChosen = computed<boolean>(
    () => this.clientePicked() || !!this.cartState()?.customer,
  );
  /**
   * «Consumidor final» viene marcado de entrada (Rafael 15:21) cuando la
   * tienda lo tiene por defecto y la venta lo admite, pero no cuenta como
   * elección: el paso Cliente sigue abierto hasta que el cajero lo confirma.
   */
  readonly anonymousPreselected = computed<boolean>(
    () =>
      !this.clienteChosen() &&
      this.saleMode() === 'anonymous' &&
      this.canBeAnonymous() &&
      !this.anonymousBlockedByDelivery(),
  );
  /** Modo de venta marcado en «Tipo de venta» (null = ninguno marcado). */
  readonly shownSaleMode = computed<'anonymous' | 'alias' | 'customer' | null>(() => {
    if (this.clienteChosen()) return this.saleMode();
    return this.anonymousPreselected() ? 'anonymous' : null;
  });
  /**
   * ADENDA 7 — sube en cada `initializeCheckoutFlow()`. El effect S1 lo lee
   * para volver a correr DESPUÉS de sembrar el flujo: corre antes que el
   * effect de apertura, y tras una venta `autoAdvancePending` ya era true, así
   * que sin esta señal la 2.ª venta se quedaba en «Pedido» (Enter no armaba
   * la venta rápida).
   */
  private readonly flowSeed = signal<number>(0);
  /** S8: with a table, Cobro is an optional muted row until «Cobrar ahora». */
  readonly cobroExpanded = signal<boolean>(false);
  /** Primary action published by the payment step (`ctaChange`). */
  readonly paymentCta = signal<PosPaymentCta | null>(null);
  /**
   * R7 — quick sale in three Enter presses: the first opened this panel (POS),
   * the second accepts the defaults (arms it), the third charges. Disarmed by
   * any other key, a pointer interaction or a new sale.
   */
  readonly quickSaleArmed = signal<boolean>(false);
  /** Visible confirmation of what the next Enter charges (only while armed). */
  readonly quickSaleHint = computed<string | null>(() => {
    if (!this.quickSaleArmed()) return null;
    if (!this.quickSaleEligible()) {
      return this.quickSalePreparing() ? 'Cargando métodos de pago…' : null;
    }
    const method = this.paymentStep()?.selectedMethodName() ?? 'Efectivo';
    const total = this.currencyService.format(this.totalToCollect());
    return `Para llevar · Consumidor final · ${method} ${total}. Pulsa Enter para cobrar.`;
  });

  onPaymentCta(cta: PosPaymentCta): void {
    this.paymentCta.set(cta);
  }

  // ── Reservation (S4, S5): the cart carries a booking scheduled elsewhere ──
  readonly reservationItems = computed<CartItem[]>(() =>
    (this.cartState()?.items ?? []).filter(
      (i) => !!i.booking && !!(i.booking.date || i.booking.start_time || (i.booking.booking_id ?? 0) > 0),
    ),
  );
  /** Editing an existing order keeps its own CTA («Actualizar»). */
  readonly isReservation = computed<boolean>(
    () => this.effectiveMode() !== 'edit' && this.reservationItems().length > 0,
  );
  /** The service decides the modality: 'home' → domicilio, otherwise in the shop. */
  readonly reservationLocation = computed<'home' | 'shop'>(() =>
    this.reservationItems().some((i) => i.booking?.service_location_type === 'home') ? 'home' : 'shop',
  );
  readonly reservationContext = computed<PosReservationContext | null>(() =>
    this.isReservation() ? { hasBooking: true } : null,
  );
  readonly reservationChip = computed<string>(() =>
    this.reservationLocation() === 'home' ? 'Reserva · A domicilio' : 'Reserva · En el local',
  );
  readonly panelTitle = computed<string>(() =>
    this.isReservation() ? 'Reservar servicio' : 'Finalizar venta',
  );
  /** Read-only rows of the «Reserva» section. */
  readonly reservationRows = computed<ReservationRow[]>(() =>
    this.reservationItems().map((item) => {
      const b = item.booking!;
      const who = [b.provider_name, b.station_name].filter(Boolean).join(' · ');
      const pax = b.pax_adults != null ? (b.pax_adults ?? 0) + (b.pax_children ?? 0) : null;
      return {
        item,
        name: item.product.name,
        when: [formatDateOnly(b.date), b.start_time ? `${panelClock(b.start_time)}${b.end_time ? '–' + panelClock(b.end_time) : ''}` : '']
          .filter(Boolean)
          .join(' · '),
        who,
        pax,
        modality: b.service_location_type === 'home' ? 'A domicilio' : 'En el local',
      };
    }),
  );
  /**
   * Mandatory deposit of the reserved services: the station deposit policy
   * (`booking.station_charge`) is the only per-service source today.
   */
  readonly stationDepositMin = computed<number>(() =>
    this.reservationItems().reduce(
      (sum, item) => sum + Number(stationChargeOf(item)?.min_amount ?? 0),
      0,
    ),
  );

  /** QUI-1283: one explanation per reserved service whose station asks a deposit. */
  readonly stationDepositLegends = computed(() =>
    this.reservationItems()
      .map((item) => stationChargeLegend(item))
      .filter((legend) => legend !== null),
  );

  /**
   * S8: Cobro is optional (muted) while a table is chosen and «Cobrar ahora» was not tapped.
   * Never for a saved order being edited: «Guardar en mesa» would add its products again.
   */
  readonly cobroOptional = computed<boolean>(
    () =>
      this.effectiveMode() === 'create-payment' &&
      this.stepKeys().includes('cobro') &&
      this.entregaChoice() === 'mesa' &&
      this.editingOrderId() == null &&
      !(this.entregaStep()?.needsTable?.() ?? false) &&
      !this.cobroExpanded(),
  );

  /** One row per step, stacked in the main column. */
  readonly panelSections = computed<PanelSection[]>(() => {
    const keys = this.stepKeys();
    const steps = this.steps();
    const cur = this.currentStep();
    return keys.map((key, index) => {
      let state: PanelSection['state'] = index < cur ? 'done' : index === cur ? 'open' : 'todo';
      if (key === 'cobro' && this.cobroOptional()) state = 'optional';
      return {
        key,
        index,
        label: steps[index]?.label ?? '',
        state,
        summary: state === 'done' ? this.sectionSummary(key) : '',
      };
    });
  });

  private sectionSummary(key: string): string {
    switch (key) {
      case 'entrega': {
        const choice = this.entregaChoice();
        if (choice === 'mesa') {
          const label = this.entregaStep()?.selectedTableLabel?.() ?? '';
          return label ? `Mesa · ${label}` : 'Mesa';
        }
        if (choice === 'enviar' && this.unifiedFlow()) {
          const ship = this.shippingStep();
          const method = ship?.selectedShippingMethod()?.name ?? 'Domicilio';
          const cost = this.freeShipping()
            ? 'Envío gratis'
            : `envío ${this.shippingStatusText() ?? this.currencyService.format(this.shippingCost())}`;
          const when = this.scheduledWhen();
          return [method, this.pedidoCustomerLine(), cost, when ? `Programado · ${when}` : '']
            .filter(Boolean).join(' · ');
        }
        const lane = choice === 'enviar' ? 'Domicilio' : 'Para llevar';
        const when = this.scheduledWhen();
        return when ? `${lane} · Programado · ${when}` : lane;
      }
      case 'cliente': {
        if (this.isAnonymousSale()) return 'Consumidor final';
        if (this.saleMode() === 'alias') return `Alias · ${this.customerAlias().trim() || 'sin nombre'}`;
        return this.cartState()?.customer ? this.customerDisplayName : 'Cliente registrado';
      }
      case 'envio': {
        const ship = this.shippingStep();
        const address = ship?.addressSummary?.() ?? '';
        const cost = this.currencyService.format(this.shippingCost());
        return [address, `envío ${cost}`].filter(Boolean).join(' · ');
      }
      default:
        return '';
    }
  }

  /** R1 — «jue 10 dic · 08:00–09:00» of the scheduled order; empty without slot. */
  scheduledWhen(): string {
    if (!this.scheduledActive()) return '';
    const day = this.scheduledOrders.selectedDay();
    const slot = day?.slots.find((s) => s.start === this.scheduledOrders.selectedStart());
    if (!day || !slot) return '';
    return `${formatDateOnly(day.date)} · ${slot.local_start}–${slot.local_end}`;
  }

  /** A section is complete when its defaults already answer it (S1). */
  private isSectionComplete(key: string): boolean {
    switch (key) {
      case 'entrega':
        if (!this.entregaPicked()) return false;
        if (this.scheduledActive() && !this.scheduledOrders.hasSlot()) return false;
        if (this.unifiedDelivery()) return this.unifiedDeliveryAnswered();
        return !(this.entregaStep()?.needsTable?.() ?? false);
      case 'cliente':
        if (!this.clienteChosen()) return false;
        if (this.addressInCliente()) return false; // the address is confirmed by the cashier
        return this.clienteIdentityComplete();
      case 'envio':
        return this.shippingStep()?.canConfirm?.() ?? false;
      default:
        return false;
    }
  }

  /**
   * pos-envio-flujo — «Pedido» con envío queda respondido con: método elegido,
   * quién recibe (cliente o alias), dirección completa si el método la pide y
   * la cotización terminada, haya salido bien o mal (un fallo se resuelve en
   * «Cobro» con el aviso, no reteniendo al cajero aquí).
   */
  private unifiedDeliveryAnswered(): boolean {
    const ship = this.shippingStep();
    if (!this.pedidoMethodSynced()) return false;
    if (!ship?.selectedShippingMethod()) return false;
    if (this.awaitingPickedCustomer()) return false;
    // AJUSTE 2 (un clic): sin cliente, el clic del método ya responde
    // «Pedido» y el cliente se elige en «Cliente»; la dirección y la
    // cotización se revisan aquí cuando el cliente llega (ver
    // `returnToPedidoForDelivery`).
    if (!this.pedidoIdentityResolved()) return !this.deliveryIdentityPending();
    if (ship.requiresAddress() && !ship.deliveryDetailsComplete()) return false;
    return !ship.isCalculatingShipping();
  }

  /**
   * H3 — el cliente elegido todavía no llegó al carrito (asíncrono), ni al
   * motor de envío: su entrada se actualiza después de los efectos del shell,
   * y hasta entonces todavía tiene la dirección y la cotización del anterior.
   */
  private awaitingPickedCustomer(): boolean {
    const pending = this.pendingDeliveryCustomerId();
    if (!this.deliveryIdentityPending() || pending == null) return false;
    const engineCustomerId = this.shippingStep()?.cartState()?.customer?.id ?? null;
    return (this.cartState()?.customer?.id ?? null) !== pending || engineCustomerId !== pending;
  }

  /** Lo único que falta en «Pedido» es la cotización que va en camino. */
  private unifiedDeliveryAwaitingQuote(): boolean {
    const ship = this.shippingStep();
    // The method tapped in «Pedido» reaches the engine on the next change
    // detection (and mounts it when the lane was «Para llevar»): until then
    // the section is waiting for it, never judged on the previous method.
    if (!this.pedidoMethodSynced()) return true;
    if (this.awaitingPickedCustomer()) return true;
    if (!ship?.selectedShippingMethod() || !this.pedidoIdentityResolved()) return false;
    if (ship.requiresAddress() && !ship.deliveryDetailsComplete()) return false;
    return ship.isCalculatingShipping();
  }

  /**
   * P1-1 — invariant: «Pedido» is only judged against the method the cashier
   * tapped once the engine holds it. Before that, the engine still carries the
   * previous method (or is not mounted), and evaluating it would either stall
   * the advance or jump to «Cobro» on a stale, complete pickup.
   */
  private pedidoMethodSynced(): boolean {
    const picked = this.pickedMethodId();
    if (picked == null || !this.unifiedDelivery()) return true;
    return this.shippingStep()?.selectedShippingMethod?.()?.id === picked;
  }

  /** Who buys is answered: consumidor final, a typed alias or a registered customer. */
  private clienteIdentityComplete(): boolean {
    if (this.isAnonymousSale()) return true;
    if (this.saleMode() === 'alias') return !!this.customerAlias().trim();
    return !!this.cartState()?.customer;
  }

  /**
   * R3 — the open section is answered by the tap that just happened. Unlike
   * {@link isSectionComplete} (defaults on opening), here the delivery details
   * beside Cliente count once the cashier picked them.
   */
  private sectionAnsweredByTap(key: string): boolean {
    if (key === 'cliente' && this.addressInCliente()) {
      return this.clienteIdentityComplete() && (this.shippingStep()?.deliveryDetailsComplete() ?? false);
    }
    return this.isSectionComplete(key);
  }

  /**
   * R3 · regla general — único auto-avance del panel: un clic que deja completa
   * la sección abierta pasa solo a la siguiente que todavía necesita al cajero.
   * Solo responde a interacciones dentro de esa sección (nunca al entrar ni al
   * volver a ella), nunca pasa de Cobro y nunca cobra: el cobro sigue siendo
   * una acción explícita. Si falta un dato, la sección se queda y lo muestra.
   */
  onSectionInteraction(key: string, opts: { flashMissing?: boolean; deferred?: boolean } = {}): void {
    if (this.currentStepKey() !== key) return;
    if (!this.sectionAnsweredByTap(key)) {
      if (this.sectionAwaiting(key)) {
        // The tap did answer the section; only the shipping quote it relaunched
        // is still on its way. Advance once it lands (see the deferred effect).
        this.tapAdvancePending.set(key);
      } else if (opts.flashMissing !== false) {
        this.flashMissingInSection(key);
      }
      return;
    }
    this.tapAdvancePending.set(null);
    // «Cambiar dirección» abrió la lista de sedes en «Pedido»: con la
    // dirección ya respondida, al volver se ve contraída (P3).
    if (key === 'entrega') {
      this.deliveryDetailsOpen.set(false);
      this.deliveryIdentityPending.set(false);
      this.pendingDeliveryCustomerId.set(null);
    }
    const keys = this.stepKeys();
    let target = this.currentStep() + 1;
    while (target < keys.length - 1 && this.isSectionComplete(keys[target])) target++;
    this.autoAdvanceTo(target);
    // The second click of a double click must not land on the section
    // that this advance just opened (see `guardClickAfterAutoAdvance`). Only a
    // pointer can double click: keyboard and deferred advances do not arm it.
    this.autoAdvancedAt = !opts.deferred && this.lastInputWasPointer ? performance.now() : 0;
    // The section this tap opened may itself be waiting for the quote the tap
    // relaunched (address/method beside Cliente → Envío «Calculando…»): it
    // moves on by itself when the quote completes it.
    const landed = keys[target];
    if (target < keys.length - 1 && this.sectionAwaiting(landed)) this.tapAdvancePending.set(landed);
    this.focusActiveStepSoon();
  }

  /**
   * R3 — the section is incomplete only because an asynchronous answer is on
   * its way (the shipping quote): it is waiting, not missing anything, so it
   * shows no error and moves on when the answer arrives.
   */
  private sectionAwaiting(key: string): boolean {
    if (key === 'entrega' && this.unifiedDelivery()) return this.unifiedDeliveryAwaitingQuote();
    if (key !== 'envio') return false;
    return this.shippingStep()?.isCalculatingShipping() ?? false;
  }

  /** R3 — a delivery tap inside the open section (method, saved address or rate). */
  onShippingSelection(): void {
    const key = this.currentStepKey();
    if (key === 'cliente' || key === 'envio' || (key === 'entrega' && this.unifiedDelivery())) {
      this.onSectionInteraction(key);
    }
  }

  /**
   * R3 — a tap that leaves its section incomplete points at what is missing,
   * without painting errors on fields the cashier did not reach yet (those
   * stay for «Continuar» / Enter).
   */
  private flashMissingInSection(key: string): void {
    if (key === 'entrega' && this.unifiedDelivery() && !this.unifiedDeliveryAnswered()) {
      // Sin cliente el buscador ya está a la vista debajo: un clic no pinta
      // errores; con cliente, señala la parte de la dirección que falta.
      if (this.pedidoIdentityResolved()) this.shippingStep()?.revealMissingDetail();
    } else if (key === 'entrega' && this.scheduledActive()) {
      // ADENDA-3: el domicilio ya está respondido (o es para llevar) y solo
      // falta el día/franja del pedido programado.
      this.scheduledOrders.showValidation.set(true);
    } else if (key === 'cliente' && this.addressInCliente() && this.clienteIdentityComplete()) {
      this.shippingStep()?.revealMissingDetail();
    } else if (key === 'envio') {
      this.shippingStep()?.revealMissingDetail();
    }
  }

  /**
   * R3 — a tap answered the open section but part of the answer is still on
   * its way: the saved address of a just-picked delivery customer, or the
   * shipping quote that a method/address tap relaunched. The section advances
   * as soon as that answer completes it, as long as the cashier has not moved
   * on (another key, tap or section).
   */
  private readonly tapAdvancePending = signal<string | null>(null);

  /** H4 — el cliente cambió estando en Cobro: revisar si falta la dirección. */
  private readonly cobroAddressRecheck = signal(false);

  /** `performance.now()` of the last auto-advance (0 = none). */
  private autoAdvancedAt = 0;

  /** The last decision came from a pointer (mouse/touch), not the keyboard. */
  private lastInputWasPointer = false;

  /**
   * Clicks this soon after an auto-advance are the tail of a double
   * click on the option that advanced, not a decision in the new section.
   */
  private guardClickAfterAutoAdvance(event: MouseEvent): void {
    // Only the tail of a real double click (`detail >= 2`, the second click of
    // the same gesture) is dropped. A fresh single tap — a fast cashier who
    // picks «Para llevar» and then a payment method — and a click synthesized
    // by the keyboard (`detail === 0`) are always deliberate.
    if (!this.autoAdvancedAt || event.detail < 2) return;
    if (performance.now() - this.autoAdvancedAt > AUTO_ADVANCE_CLICK_GUARD_MS) {
      this.autoAdvancedAt = 0;
      return;
    }
    const target = event.target as HTMLElement | null;
    if (!target?.closest?.('.checkout-main .step-panel:not(.step-hidden)')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  /**
   * The panel just reached its last section, so the footer now registers the
   * sale. `auto`: the panel moved by itself. `press`: the cashier asked for it
   * with «Continuar», Enter or «Cobrar ahora».
   */
  private registerHold: { kind: 'auto' | 'press'; since: number } | null = null;

  private holdRegister(kind: 'auto' | 'press'): void {
    if (!this.isLastStep()) return;
    const hold = { kind, since: performance.now() };
    this.registerHold = hold;
    // Count from the moment the section is painted: on a slow device a click
    // queued during the render has not seen it yet.
    afterNextRender(() => (hold.since = performance.now()), { injector: this.injector });
  }

  /** Every advance the cashier did not ask for with «Continuar» goes through here. */
  private autoAdvanceTo(index: number): void {
    const from = this.currentStep();
    this.goToStep(index);
    if (this.currentStep() !== from) this.holdRegister('auto');
  }

  /** «Continuar», Enter or an arrow: same advance as always, asked for by the cashier. */
  private continueByCashier(source: 'arrows' | 'enter' | 'button'): void {
    const from = this.currentStep();
    this.attemptNextStep({ source });
    if (this.currentStep() !== from) this.holdRegister('press');
    this.focusActiveStepSoon();
  }

  /**
   * True while a click or key that would register the sale must be ignored
   * because the cashier has not had time to see the section that just opened.
   * After an automatic advance any input is held; after an explicit one, only
   * the second click of a double click: a separate click or Enter on «Cobrar»
   * is a decision and is never lost (a held Enter is dropped by `event.repeat`).
   */
  private registerHeld(event?: UIEvent): boolean {
    const hold = this.registerHold;
    if (!hold) return false;
    const elapsed = performance.now() - hold.since;
    if (hold.kind === 'auto') return elapsed < AUTO_ADVANCE_REGISTER_HOLD_MS;
    // `detail` is the click count; keys and keyboard clicks carry 0.
    return (event?.detail ?? 1) > 1 && elapsed < AUTO_ADVANCE_CLICK_GUARD_MS;
  }

  private firstIncompleteIndex(): number {
    const keys = this.stepKeys();
    for (let i = 0; i < keys.length; i++) {
      if (!this.isSectionComplete(keys[i])) return i;
    }
    return Math.max(0, keys.length - 1);
  }

  /**
   * «Editar» on a collapsed row: reopen it; completing it collapses it again.
   *
   * QUI-1255 — con «Editar datos del cliente» abierto no se cambia de sección:
   * descartaría lo escrito sin avisar (mismo criterio que el pie bloqueado).
   */
  editSection(index: number): void {
    if (this.customerQuickEditOpen()) return;
    this.goToStep(index);
    if (this.stepKeys()[index] === 'cobro') this.cobroExpanded.set(true);
    if (this.stepKeys()[index] === 'cliente') this.openClienteForEdit();
    this.focusActiveStepSoon();
  }

  /** QUI-1255 — abre la edición inline sin cambiar el paso activo ni perder el carrito. */
  openCustomerQuickEdit(): void {
    if (!this.canQuickEditCurrentCustomer() || this.footerProcessing()) return;
    this.quickEditCustomerId.set(this.cartState()?.customer?.id ?? null);
  }

  closeCustomerQuickEdit(): void {
    this.quickEditCustomerId.set(null);
  }

  /** QUI-1255 — el cliente se guardó en DB: refresca la venta en curso y contrae la edición. */
  onCustomerQuickEdited(customer: PosCustomer): void {
    this.closeCustomerQuickEdit();
    this.customerUpdated.emit(customer);
  }

  /**
   * QUI-1255 — los datos principales ya están en la base pero la dirección
   * falló: la venta se refresca igual (retención, titular, envío) y la edición
   * sigue abierta para reintentar la dirección.
   */
  onCustomerQuickEditPartiallySaved(customer: PosCustomer): void {
    this.customerPartiallyUpdated.emit(customer);
  }

  /**
   * Rafael 15:21 (4b) — «Editar» de Cliente es un solo paso: con un cliente
   * registrado abre de una vez su buscador (elegir otro o crear uno); con
   * alias, el campo del alias. «Volver» deja el cliente que ya estaba.
   */
  private openClienteForEdit(): void {
    if (this.saleMode() === 'customer' && this.cartState()?.customer) {
      this.customerPickerOpen.set(true);
      this.goToClienteSubStep(1);
    } else if (this.saleMode() === 'alias') {
      this.goToClienteSubStep(1);
    }
  }

  /** S8: «Cobrar ahora» expands the optional Cobro row. */
  expandCobro(): void {
    this.cobroExpanded.set(true);
    this.goToStepKey('cobro');
    this.focusActiveStepSoon();
  }

  onEditReservation(item: CartItem): void {
    this.editReservation.emit(item);
  }

  /**
   * Footer primary action (one button for every section and mode).
   *
   * QUI-1255 — con «Editar datos del cliente» abierto, cobrar o continuar
   * usaría el cliente anterior y descartaría la edición en silencio: el pie se
   * bloquea con la pista hasta que se guarde o se cancele.
   */
  readonly primaryCta = computed<PanelCta>(() => {
    const cta = this.basePrimaryCta();
    return this.customerQuickEditOpen()
      ? { ...cta, disabled: true, hint: CUSTOMER_QUICK_EDIT_PENDING_HINT }
      : cta;
  });

  private readonly basePrimaryCta = computed<PanelCta>(() => {
    const processing = this.footerProcessing();
    const mode = this.effectiveMode();
    if (!this.isLastStep() || this.cobroNeedsAdvance()) {
      return { kind: 'continue', label: 'Continuar', disabled: processing, hint: null };
    }
    if (this.cobroOptional()) {
      const table = this.entregaStep()?.selectedTableLabel?.() ?? '';
      return {
        kind: 'save-table',
        label: `Guardar en ${table || 'mesa'} y enviar a cocina`,
        disabled: processing || this.draftDeliveryBlocked(),
        hint: null,
      };
    }
    if (mode === 'create-draft') {
      return {
        kind: 'submit',
        label: this.isReservation() ? 'Guardar reserva' : this.confirmLabel(),
        disabled: this.confirmDisabled(),
        hint: null,
      };
    }
    if (mode === 'edit') {
      return {
        kind: 'submit',
        label: this.confirmLabel(),
        disabled: this.confirmDisabled(),
        hint: this.orderChangedAfterUpdate() ? 'La orden cambió: actualízala antes de cobrar' : null,
      };
    }
    const cta = this.paymentCta();
    let label = cta?.label ?? this.confirmLabel();
    if (this.scheduledActive() && cta?.kind === 'pay') label = 'Programar pedido';
    if (this.effectiveIntent() === 'delivery' && !cta) label = this.confirmLabel();
    const hint = this.cartService.couponChecking()
      ? 'Recalculando el descuento…'
      : this.shippingResolving()
      ? 'Calculando envío…'
      : this.shippingBlocksCharge() ? 'Define el envío para cobrar' : cta?.hint ?? null;
    return { kind: 'submit', label, disabled: this.confirmDisabled(), hint };
  });

  /** Optional secondary button of the footer (blocked like the primary during a customer edit). */
  readonly secondaryCta = computed<PanelCta | null>(() => {
    const cta = this.baseSecondaryCta();
    return cta && this.customerQuickEditOpen() ? { ...cta, disabled: true } : cta;
  });

  private readonly baseSecondaryCta = computed<PanelCta | null>(() => {
    const processing = this.footerProcessing();
    if (this.cobroOptional() && this.isLastStep()) {
      return {
        kind: 'expand-cobro',
        label: `Cobrar ahora ${this.currencyService.format(this.totalToCollect())}`,
        disabled: processing,
        hint: null,
      };
    }
    if (this.isReservation() && this.effectiveMode() === 'create-payment' && this.isLastStep()) {
      const mustDeposit = this.stationDepositMin() > 0;
      return {
        kind: 'save-reservation',
        label: 'Guardar reserva sin cobro',
        disabled: processing || mustDeposit || this.draftDeliveryBlocked(),
        hint: mustDeposit ? 'Este servicio exige anticipo' : null,
      };
    }
    return null;
  });

  readonly footerHint = computed<string | null>(
    () => this.quickSaleHint() ?? this.primaryCta().hint ?? this.secondaryCta()?.hint ?? null,
  );

  /**
   * «Guardar borrador» stays where it exists today, except where the primary already saves
   * and in a saved table order: it would add the same products to the table's check again.
   */
  readonly showDraftButton = computed<boolean>(
    () =>
      !this.cobroOptional() &&
      !(this.editingOrderId() != null && this.tableId() != null) &&
      !(this.isReservation() && this.effectiveMode() === 'create-payment'),
  );

  onPrimaryAction(event?: UIEvent): void {
    const cta = this.primaryCta();
    if (cta.disabled) return;
    if (cta.kind !== 'continue' && this.registerHeld(event)) return;
    switch (cta.kind) {
      case 'continue':
        this.continueByCashier('button');
        return;
      case 'save-table':
        this.onSaveDraft();
        return;
      default:
        this.onPrimaryConfirm();
    }
  }

  onSecondaryAction(event?: UIEvent): void {
    const cta = this.secondaryCta();
    if (!cta || cta.disabled) return;
    if (cta.kind === 'expand-cobro') {
      this.expandCobro();
      this.holdRegister('press');
      return;
    }
    this.onDraftAction(event);
  }

  /** Footer «Guardar borrador» / «Guardar reserva sin cobro»: they register an order too. */
  onDraftAction(event?: UIEvent): void {
    if (this.registerHeld(event)) return;
    this.onSaveDraft();
  }

  /** S11: the zero-decision sale is only for the plain default sale. */
  readonly quickSaleEligible = computed<boolean>(() =>
    canFireQuickSale(this.quickSaleFacts(false)),
  );

  /**
   * R7 — the default sale is only waiting for its payment methods to load
   * (Efectivo is preselected as soon as they arrive). Enter 2 may arm it
   * meanwhile; Enter 3 only charges once `quickSaleEligible` holds.
   */
  readonly quickSalePreparing = computed<boolean>(
    () =>
      (this.paymentStep()?.awaitingDefaultMethod() ?? false) &&
      canFireQuickSale(this.quickSaleFacts(true)),
  );

  /**
   * Facts of the quick sale. With `awaitingMethod` the method still to be
   * preselected (none yet) and the CTA that depends on it are not required.
   */
  private quickSaleFacts(awaitingMethod: boolean): QuickSaleFacts {
    const pay = this.paymentStep();
    const cta = this.paymentCta();
    const method = pay?.selectedMethodType() ?? null;
    return {
      hasReservation: this.isReservation(),
      hasTable: this.entregaChoice() === 'mesa' || this.checkoutTableId() != null,
      creditMode: pay?.mode() === 'credito',
      scheduled: this.scheduledActive(),
      isDefaultSale:
        this.effectiveMode() === 'create-payment' &&
        !this.postEditPaymentMode() &&
        this.entregaChoice() === 'llevar' &&
        this.isAnonymousSale() &&
        !this.editingOrderId() &&
        this.cartState()?.linkedOrderId == null &&
        !!pay &&
        (awaitingMethod ? method === null : method === 'cash') &&
        !pay.multiEnabled() &&
        (pay.tipAmount() ?? 0) === 0,
      canChargeDefault:
        this.currentStepKey() === 'cobro' &&
        !this.footerProcessing() &&
        this.sellerCode.ready() &&
        (awaitingMethod || (cta?.kind === 'pay' && !cta.disabled)),
    };
  }

  // ── Footer projections (read from the Cobro + Envío steps) ───────────────
  readonly footerProcessing = computed<boolean>(
    () =>
      this.submittingDraft() ||
      (this.paymentStep()?.isProcessing() ?? false) ||
      (this.shippingStep()?.isProcessing() ?? false),
  );
  /**
   * QUI-1255 — «Guardar borrador» y «Cargo a habitación» guardan la venta con
   * el cliente del carrito; el «Editar» de las otras secciones descartaría lo
   * escrito y «Editar reserva» cierra el checkout: todos esperan a que se guarde
   * o se cancele la edición.
   */
  readonly checkoutActionsLocked = computed<boolean>(
    () => this.footerProcessing() || this.customerQuickEditOpen(),
  );
  readonly draftDeliveryBlocked = computed<boolean>(() =>
    this.effectiveIntent() === 'delivery' &&
    this.currentStepKey() === this.shippingSectionKey() &&
    !this.shippingStep()?.buildShippingContext(),
  );
  readonly confirmDisabled = computed<boolean>(() => {
    if (this.footerProcessing() || this.cartService.couponChecking()) return true;

    // CP-POS-MODAL-SCOPE-001 / Phase A.4 — `create-draft` does not mount the
    // Cobro step (no paymentStep instance exists). The Guardar CTA must gate
    // on the cart contents + customer gate only:
    //   - cart must have ≥1 item
    //   - if `pos.allow_anonymous_sales=false`, customer is required
    //   - if true, customer is optional; the shell still needs *some* customer
    //     OR explicit `isAnonymousSale=true` to honor the policy
    if (this.effectiveMode() === 'create-draft') {
      const state = this.cartState();
      if (!state || !(state.items?.length ?? 0)) return true;
      // QUI-737 (B.4) — el modo alias es una tercera salida legítima de "sin
      // cliente" (además de anónimo), siempre que el alias no esté vacío.
      if (this.isAnonymousSale()) return false;
      if (this.saleMode() === 'alias') return !this.customerAlias().trim();
      if (state.customer?.id != null) return false;
      // No customer picked and not anonymous → block. The shell already
      // surfaces a toast in `createRetailDraft`, so this just keeps the CTA
      // disabled to avoid a round-trip rejection.
      return !this.allowAnonymousSales();
    }

    if (this.effectiveIntent() === 'delivery') {
      // Cobro es el último paso: la validez del envío ya se garantizó por el gate
      // de navegación (onConfirm re-valida y redirige a Envío si falta). Aquí solo
      // gatea el collector — para cash_on_delivery canSubmit() es true sin monto.
      // pos-envio-flujo — envío sin calcular ni precio a mano: no se cobra
      // hasta resolverlo con el aviso de Cobro.
      if (this.shippingBlocksCharge() || this.shippingResolving()) return true;
      const pay = this.paymentStep();
      if (!pay) return true;
      return !pay.canSubmit();
    }

    // pickup (B1): idéntico al collector + gate de mesa del paso Entrega. Vale
    // para las dos posiciones de Cobro (intermedio → el CTA terminal vive en
    // Cliente; último con cliente obligatorio → vive en Cobro): lo que decide en
    // ambos casos es canSubmit() del collector, no el índice del paso.
    const step = this.paymentStep();
    if (!step) return true;
    return !step.canSubmit() || (this.entregaStep()?.needsTable() ?? false);
  });
  /** Delivery → 'Finalizar venta'. Pickup → replica el label del collector. */
  readonly confirmLabel = computed<string>(() => {
    // CP-POS-MODAL-SCOPE-001 / Phase A.1 — the terminal CTA label varies
    // by mode so the cashier knows which action will fire:
    // - create-draft → "Guardar" (saves draft, no payment)
    // - edit         → "Actualizar" (PUT /editor)
    // - create-payment / delivery / pickup → existing copy
    if (this.effectiveMode() === 'create-draft') return 'Guardar';
    if (this.effectiveMode() === 'edit') return 'Actualizar';
    if (this.effectiveIntent() === 'delivery') return 'Finalizar venta';
    const step = this.paymentStep();
    if (!step) return 'Confirmar Pago';
    // QUI-1160: a $0 sale has nothing to charge.
    if (step.noCharge()) return 'Finalizar venta';
    if (step.mode() === 'credito') return 'Crear Venta a Crédito';
    if (step.isWompiSelected()) return 'Pagar con Wompi';
    const type = step.selectedMethodType();
    if (type === 'cash') return 'Cobrar';
    if (type === 'wallet') return 'Pagar con Wallet';
    return 'Confirmar Pago';
  });

  /**
   * True while the major step is 'cobro' AND the Cobro sub-wizard still has
   * sub-steps pending before Monto. Lets the footer keep showing "Siguiente"
   * (driving Forma de pago → Método → Monto via {@link attemptNextStep}) instead
   * of the terminal CTA — imprescindible en TODO flujo donde Cobro es el último
   * paso mayor (delivery, y pickup con {@link customerRequired}), porque
   * {@link isLastStep} forzaría el CTA terminal desde el primer sub-paso y dejaría
   * el sub-wizard de pago sin navegación (el bug).
   */
  readonly cobroNeedsAdvance = computed<boolean>(
    () =>
      this.currentStepKey() === 'cobro' &&
      // Modo crédito: el sub-wizard del collector colapsa a ['Forma de pago',
      // 'Plan de crédito'] (sin 'Monto'). El monto se deriva del plan; no hay
      // sub-paso que confirmar con "Aceptar". Si dejamos que `cobroNeedsAdvance`
      // se quede en `true` aquí, el footer renderiza "Siguiente" en lugar del CTA
      // terminal "Crear Venta a Crédito" y el clic se consume sin disparar
      // HTTP — bug QUI-779. Cortar el modo crédito mantiene el flujo contado
      // (Forma → Método → Monto) intacto.
      this.paymentStep()?.mode() !== 'credito' &&
      (this.paymentStep()?.hasPendingSubSteps() ?? false),
  );

  /**
   * Remount key for the projected checkout content. Incremented ONLY by
   * {@link resetState} (successful finalization) to force Angular to destroy +
   * recreate the payment-step/collector, shipping-step and consumo-step with a
   * pristine internal state. Projected content inside <app-modal> is NOT
   * destroyed on close (only detached from the DOM), and the collector only
   * resets on `context()` change (fires once), so without this its selected
   * method / cash amount / mode leak into the next sale — including across
   * cobro↔envío flows. Cancel never bumps it, so a mid-checkout close preserves
   * the operator's selections (QUI-482 invariant).
   */
  readonly contentEpoch = signal(0);

  constructor() {
    // Ensure currency is loaded for the Resumen rail (| currency pipe).
    this.currencyService.loadCurrency();

    // pos-envio-flujo — métodos de envío para la lista de «Pedido»: una sola
    // petición, al abrir el panel por primera vez (el motor conserva la suya).
    effect(() => {
      if (!this.isOpen() || !this.unifiedFlow() || this.pedidoMethodsRequested) return;
      untracked(() => this.loadPedidoMethods());
    });

    // P1-A r2 — si la carga propia del motor falló y la de «Pedido» no (o un
    // «Reintentar» la recuperó), el motor toma la lista de «Pedido»: así el
    // método pulsado siempre le llega y «Pedido» nunca se queda esperando.
    effect(() => {
      const ship = this.shippingStep();
      if (!ship || !this.unifiedFlow() || !ship.methodsLoadFailed()) return;
      if (this.pedidoMethodsStatus() !== 'ready') return;
      const methods = this.pedidoShippingMethods();
      untracked(() => ship.adoptShippingMethods(methods));
    });

    // Rafael 15:46 — cuadro de carga de la columna principal al abrir.
    effect(() => {
      const open = this.isOpen();
      const loading = this.mainDataLoading();
      untracked(() => this.syncMainGate(open, loading));
    });

    this.destroyRef.onDestroy(() => {
      if (this.shippingNoticeFlashTimer) clearTimeout(this.shippingNoticeFlashTimer);
      this.clearMainGateTimers();
      // QUI-1284 — el servicio vive en `root`: salir del POS sin cobrar no deja
      // el código de vendedor puesto para la siguiente venta.
      this.sellerCode.clear();
    });

    // Capture phase, so it runs before any handler of the section that an
    // auto-advance just opened.
    const shellHost = this.host.nativeElement as HTMLElement;
    const onClickCapture = (event: MouseEvent) => this.guardClickAfterAutoAdvance(event);
    shellHost.addEventListener('click', onClickCapture, true);
    this.destroyRef.onDestroy(() => shellHost.removeEventListener('click', onClickCapture, true));

    // R3 — deferred advance: fires once the asynchronous customer address or
    // shipping quote completes the section, unless the cashier already moved
    // on (another section, key or tap clears it). A quote that lands without
    // completing the section (error, no rate) leaves it to the cashier.
    effect(() => {
      const key = this.tapAdvancePending();
      if (!key) return;
      if (!this.isOpen() || this.currentStepKey() !== key) {
        untracked(() => this.tapAdvancePending.set(null));
        return;
      }
      if (!this.sectionAnsweredByTap(key)) {
        if (key === 'envio' && !this.sectionAwaiting(key)) {
          untracked(() => this.tapAdvancePending.set(null));
        }
        return;
      }
      untracked(() => this.onSectionInteraction(key, { flashMissing: false, deferred: true }));
    });

    // Hotfix pos-cliente — foco en la dirección del domicilio cuando el
    // cliente recién elegido/creado ya está en el carrito y en el motor.
    effect(() => {
      if (!this.deliveryAddressFocusPending()) return;
      if (!this.isOpen() || !this.unifiedDelivery()) {
        untracked(() => this.deliveryAddressFocusPending.set(false));
        return;
      }
      const ship = this.shippingStep();
      const customerId = this.cartState()?.customer?.id ?? null;
      if (customerId == null || this.awaitingPickedCustomer()) return;
      if (!ship || (ship.cartState()?.customer?.id ?? null) !== customerId ||
        ship.addressBelongsToOtherCustomer()) return;
      untracked(() => {
        this.deliveryAddressFocusPending.set(false);
        afterNextRender(() => queueMicrotask(() => this.focusDeliveryAddress()), { injector: this.injector });
      });
    });

    // Hotfix pos-direccion-cliente (H4) — red de seguridad: si el cliente del
    // carrito cambia estando en «Cobro» con envío a domicilio y el nuevo no
    // trae dirección, se vuelve a «Pedido» con el formulario a la vista; nunca
    // se queda en Cobro con «Sin dirección». Un fallo de cotización sigue
    // siendo del aviso de Cobro (solo aplica a la dirección que falta).
    let lastCobroCustomerId: number | null | undefined;
    effect(() => {
      const customerId = this.cartState()?.customer?.id ?? null;
      untracked(() => {
        const changed = lastCobroCustomerId !== undefined && customerId !== lastCobroCustomerId;
        lastCobroCustomerId = customerId;
        if (changed && this.isOpen() && this.unifiedDelivery() && this.currentStepKey() === 'cobro') {
          this.cobroAddressRecheck.set(true);
        }
      });
    });
    effect(() => {
      if (!this.cobroAddressRecheck()) return;
      const ship = this.shippingStep();
      const customerId = this.cartState()?.customer?.id ?? null;
      if (!ship || !this.isOpen() || !this.unifiedDelivery() || this.currentStepKey() !== 'cobro') {
        untracked(() => this.cobroAddressRecheck.set(false));
        return;
      }
      // Espera a que el motor reciba el carrito nuevo y rehidrate la dirección.
      if ((ship.cartState()?.customer?.id ?? null) !== customerId || ship.addressBelongsToOtherCustomer()) return;
      const missing = ship.missingDeliveryDetail();
      untracked(() => {
        this.cobroAddressRecheck.set(false);
        if (missing !== 'address') return;
        this.tapAdvancePending.set(null);
        this.deliveryDetailsOpen.set(true);
        if (ship.addressId() == null) ship.addressEditing.set(true);
        this.goToStepKey('entrega');
        this.focusActiveStepSoon();
      });
    });

    // Reactive sync: derive the anonymous flag from settings unless the user
    // explicitly overrode it or a customer is already attached to the cart.
    effect(() => {
      const allow = this.allowAnonymousSales();
      const asDefault = this.anonymousSalesAsDefault();
      const override = this.userOverrideAnonymous();
      const hasCartCustomer = !!this.cartState()?.customer;
      const effective = !allow
        ? false
        : (override ?? (hasCartCustomer ? false : asDefault));
      untracked(() => {
        // QUI-737 (B.4) — no pelear una elección explícita de alias.
        if (this.saleMode() === 'alias') return;
        const desired = effective ? 'anonymous' : 'customer';
        if (this.saleMode() !== desired) this.saleMode.set(desired);
      });
    });

    // First-render only: apply the config-driven "Venta Anónima" default once,
    // as soon as the POS settings resolve and the operator has NOT overridden the
    // toggle. This REPLACES the retired reset-on-open effect — opening the modal no
    // longer resets ANY shell signal, so closing mid-checkout and reopening
    // preserves the operator's selections (QUI-482 invariant). The pristine reset
    // now happens only on a successful finalization (see resetState()).
    effect(() => {
      const allow = this.allowAnonymousSales();
      // Read the default too so the effect re-evaluates when settings resolve.
      void this.anonymousSalesAsDefault();
      if (this.anonymousDefaultSynced()) return;
      if (!allow) return; // settings not resolved yet (or anonymous disabled)
      untracked(() => {
        if (this.userOverrideAnonymous() === null) {
          this.syncAnonymousSaleState();
        }
        this.anonymousDefaultSynced.set(true);
      });
    });

    // Clamp the cursor when the steps array shrinks (intent / pay-timing change).
    effect(() => {
      const len = this.stepKeys().length;
      untracked(() => {
        if (this.currentStep() >= len) {
          this.currentStep.set(Math.max(0, len - 1));
        }
      });
    });

    // CP-POS-MODAL-SCOPE-001 / Phase A.1 — when `mode` flips (e.g. parent
    // opens the shell again with a different intent), reset the top-level
    // cursor AND the Cliente sub-cursor so we never land on an out-of-range
    // step (e.g. mode='edit' → mode='create-draft' would otherwise leave
    // currentStep=1 on a single-step wizard). Reset is idempotent.
    effect(() => {
      this.mode();
      untracked(() => {
        this.currentStep.set(0);
        this.clienteSubStep.set(0);
        // CP-POS-MODAL-SCOPE-001 / Phase F.10 — clear the post-edit autoExecute
        // suppress + the internal post-edit payment flag when the parent
        // re-opens the shell with a (possibly different) mode, so the NEXT open
        // in mode='create-payment' (fresh sale, not post-edit) keeps the
        // original auto-fire behaviour.
        this.suppressAutoExecute.set(false);
        this.postEditPaymentMode.set(false);
      });
    });

    // Pedido programado: cerrar el modal NO descarta fecha, franja, método ni
    // dirección (S4). La elección se limpia solo al cobrar, al vaciar el carrito
    // (ver el efecto de apertura) o con "Quitar programación".

    // S4: a reservation decides its own lane (home → domicilio, shop → local).
    effect(() => {
      const loc = this.isReservation() ? this.reservationLocation() : null;
      untracked(() => {
        if (loc === this.lastReservationLocation) return;
        this.lastReservationLocation = loc;
        if (!loc) return;
        this.applyReservationLane(loc);
      });
    });

    // Una reserva de servicio no es un pedido programado: si quedó una
    // programación activa (p. ej. se quitó el producto de un carrito mixto ya
    // programado), se descarta y la reserva vuelve a su propio carril.
    effect(() => {
      if (!this.serviceReservationSale() || !this.scheduledOrders.active()) return;
      untracked(() => {
        this.scheduledOrders.reset();
        this.applyReservationLane(this.reservationLocation());
      });
    });

    // S1: land on the first section that still needs the cashier.
    effect(() => {
      this.flowSeed();
      if (!this.autoAdvancePending() || !this.isOpen()) return;
      // Readiness: the POS settings drive the defaults; wait for them.
      if (this.settingsFacade.pos() == null) return;
      const target = this.firstIncompleteIndex();
      untracked(() => {
        if (this.currentStep() === target) return;
        this.currentStep.set(target);
        this.holdRegister('auto');
      });
    });

    // Pedido programado y reserva: siempre con cliente (S1, S5). Sin venta
    // anónima ni alias.
    effect(() => {
      if (!this.scheduledActive() && !this.isReservation()) {
        // E2E D2 — «Quitar» la programación devuelve la venta a lo que era:
        // la elección de venta anónima vuelve a la de antes de programar (o a
        // la que dan los ajustes), así «Para llevar» con consumidor final
        // llega a Cobro como una venta normal. Un cliente ya elegido se queda.
        // P1-B r2 — también vuelven el alias y el modo «alias».
        const before = this.saleBeforeForced;
        if (!before) return;
        this.saleBeforeForced = null;
        untracked(() => {
          if (this.cartState()?.customer) return;
          this.userOverrideAnonymous.set(before.override);
          if (before.mode === 'alias') {
            this.customerAlias.set(before.alias);
            this.saleMode.set('alias');
          }
        });
        return;
      }
      const mode = this.saleMode();
      if (mode === 'customer') return;
      untracked(() => {
        if (!this.saleBeforeForced) {
          this.saleBeforeForced = {
            mode,
            alias: this.customerAlias(),
            override: this.userOverrideAnonymous(),
          };
        }
        this.userOverrideAnonymous.set(false);
        this.customerAlias.set('');
        this.saleMode.set('customer');
      });
    });

    // Separa el foco por apertura del inicio de checkout: cerrar el modal no
    // reinicia el flujo, pero abrir una identidad nueva sí vuelve a sembrarlo.
    effect(() => {
      const open = this.isOpen();
      const flowKey = this.checkoutFlowIdentity();
      const cart = this.cartState();
      const cartIsEmpty = !cart || cart.items.length === 0;
      const initialEntrega = this.initialEntrega();
      const tableId = this.tableId();
      untracked(() => {
        const opened = open && !this.wasOpen;
        const hadPreviousFlow = this.initializedFlowKey !== undefined;
        const enteredEmptyCart = this.lastCartWasEmpty === false && cartIsEmpty &&
          hadPreviousFlow && !flowKey?.startsWith('order:');
        if (enteredEmptyCart) {
          // clearCart/remove-last-item is a fresh-flow boundary even when a
          // legacy free cart keeps the same createdAt or has no timestamp.
          this.emptyCartBoundary = true;
          this.initializedFlowKey = undefined;
          // Carrito vaciado (o venta cobrada): el pedido programado termina.
          this.scheduledOrders.reset();
        }

        const promotionDuringOpenFlow = open && !opened && hadPreviousFlow &&
          !this.emptyCartBoundary && !cartIsEmpty;
        const promotedCartToOrder = promotionDuringOpenFlow && !this.editingOrderId() &&
          cart?.linkedOrderId != null && this.lastCartWasEmpty === false &&
          !this.initializedFlowKey?.startsWith('order:');
        const promotedTableSession = promotionDuringOpenFlow && this.lastCartWasEmpty === false &&
          this.initializedTableId === null && tableId != null &&
          !flowKey?.startsWith('order:');
        if (promotedCartToOrder || promotedTableSession) {
          // Adopting the current in-progress cart/session is a continuation,
          // not a new checkout; remember its durable identity for next reopen.
          this.initializedFlowKey = flowKey;
          this.initializedTableId = tableId;
        }

        const tableChanged = !promotedTableSession && this.initializedTableId !== undefined &&
          tableId !== this.initializedTableId && !flowKey?.startsWith('order:');
        const identityChanged = !promotedCartToOrder && !promotedTableSession &&
          this.initializedFlowKey !== undefined &&
          flowKey !== this.initializedFlowKey;
        const shouldInitialize = open && (
          (opened && this.initializedFlowKey === undefined) ||
          identityChanged || this.emptyCartBoundary || tableChanged
        );
        if (shouldInitialize) {
          if (hadPreviousFlow || this.emptyCartBoundary || tableChanged) {
            this.resetState(this.keepSellerCode());
            // Otra venta u otra mesa: la programación era de la venta anterior.
            // Reabrir la misma venta no pasa por aquí y la conserva (S4).
            this.scheduledOrders.reset();
          }
          this.initializeCheckoutFlow(flowKey, initialEntrega, tableId);
          this.emptyCartBoundary = false;
        } else if (opened) {
          this.applyHeaderEntrega();
        }
        if (opened || shouldInitialize) {
          this.focusActiveStepSoon();
        }
        this.wasOpen = open;
        this.lastCartWasEmpty = cartIsEmpty;
      });
    });

    // Reset collector whenever effectiveIntent flips (pickup <-> delivery)
    let lastIntent: CheckoutIntent | null = null;
    effect(() => {
      const intent = this.effectiveIntent();
      untracked(() => {
        if (lastIntent !== null && lastIntent !== intent) {
          this.paymentResetKey.update((k) => k + 1);
        }
        lastIntent = intent;
      });
    });

    // F-FLETE — testigo de cambio de carril de entrega. El paso Entrega
    // escribe `entregaChoice` por el two-way `[(choice)]`, sin handler de por
    // medio, así que la detección tiene que vivir sobre la señal. Todo valor
    // distinto del que sembró el shell es, por descarte, del cajero.
    effect(() => {
      const choice = this.entregaChoice();
      untracked(() => {
        if (this.seededEntrega === null) {
          this.seededEntrega = choice;
          return;
        }
        if (choice !== this.seededEntrega) {
          this.entregaTouched.set(true);
          this.autoAdvancePending.set(false);
        }
      });
    });

    // Clamp the Cliente sub-cursor when its dynamic sub-steps shrink (e.g. the
    // operator switches to an anonymous sale, or the intent flips to pickup).
    effect(() => {
      const len = this.clienteSubSteps().length;
      untracked(() => {
        if (this.clienteSubStep() >= len) {
          this.clienteSubStep.set(Math.max(0, len - 1));
        }
      });
    });

    // QUI-1255 — si el formulario dejó de mostrarse, la petición se olvida: no
    // reaparece abierto más tarde sin que el cajero pulse «Editar» otra vez.
    effect(() => {
      if (this.quickEditCustomerId() == null || this.customerQuickEditOpen()) return;
      untracked(() => this.closeCustomerQuickEdit());
    });

    // Credit sales cannot be anonymous (or alias): when the collector enters
    // credito mode, clear both flags so the customer selector is shown. Fiarse
    // a "Mesa 5" en crédito no tiene sentido — el plan a crédito se ata a una
    // persona (QUI-737 B.4; paridad con anónimo).
    effect(() => {
      if (this.paymentStep()?.mode() === 'credito') {
        const mode = this.saleMode();
        if (mode === 'anonymous' || mode === 'alias') {
          untracked(() => this.saleMode.set('customer'));
        }
      }
    });

    // Delivery still cannot be anonymous: require a customer or an alias with
    // address. Pin the anonymous override off so the configured default cannot
    // turn it back on; do not reset an explicitly selected alias (ADR-05).
    effect(() => {
      if (this.anonymousBlockedByDelivery()) {
        const mode = this.saleMode();
        if (mode === 'anonymous') {
          untracked(() => {
            this.saleMode.set('customer');
            this.userOverrideAnonymous.set(false);
          });
        }
      }
    });

  }

  private syncAnonymousSaleState(): void {
    if (!this.allowAnonymousSales()) {
      this.saleMode.set('customer');
      return;
    }
    const override = this.userOverrideAnonymous();
    const hasCartCustomer = !!this.cartState()?.customer;
    const anon =
      override ?? (hasCartCustomer ? false : this.anonymousSalesAsDefault());
    this.saleMode.set(anon ? 'anonymous' : 'customer');
  }

  private checkoutFlowIdentity(): string | null {
    const cart = this.cartState();
    const orderId = this.editingOrderId() ?? cart?.linkedOrderId ?? cart?.shippingContext?.orderId;
    if (orderId != null) return `order:${String(orderId)}`;

    const createdAt = cart?.createdAt;
    const timestamp = createdAt instanceof Date
      ? createdAt.getTime()
      : createdAt != null ? new Date(String(createdAt)).getTime() : Number.NaN;
    if (!Number.isFinite(timestamp)) return null;
    return `cart:${timestamp}:table:${this.tableId() ?? ''}`;
  }

  private initializeCheckoutFlow(
    flowKey: string | null,
    initialEntrega: EntregaChoice,
    tableId: number | null,
  ): void {
    const hasTable =
      tableId != null ||
      (typeof this.integration?.hasOpenTableSession === 'function'
        ? this.integration.hasOpenTableSession()
        : this.integration?.currentTableSession?.() != null);
    const headerEntrega = this.effectiveMode() === 'edit' ? null : this.headerEntrega();
    const defaultEntrega = headerEntrega !== null
      ? headerEntrega
      : initialEntrega === 'enviar'
      ? 'enviar'
      : hasTable && initialEntrega === 'llevar'
        ? 'mesa'
        : initialEntrega;

    let lane: EntregaChoice = defaultEntrega;
    this.lastReservationLocation = this.isReservation() ? this.reservationLocation() : null;
    if (this.lastReservationLocation === 'home') lane = 'enviar';
    else if (this.lastReservationLocation === 'shop' && lane === 'enviar') lane = 'llevar';

    this.currentStep.set(0);
    this.clienteSubStep.set(0);
    this.cobroExpanded.set(false);
    this.autoAdvancePending.set(this.effectiveMode() !== 'edit');
    this.flowSeed.update((n) => n + 1);
    this.pickedMethodId.set(null);
    this.deliveryDetailsOpen.set(false);
    this.seededEntrega = lane;
    this.entregaChoice.set(lane);
    this.entregaTouched.set(false);
    // «Para llevar» es solo el carril interno por defecto: no es una elección.
    // Mesa abierta, domicilio pedido desde el carrito, reserva o edición de
    // orden sí llegan decididos de antes.
    const editing = this.effectiveMode() === 'edit';
    this.entregaPicked.set(
      editing || this.isReservation() || lane !== 'llevar' || headerEntrega !== null,
    );
    this.clientePicked.set(editing);
    this.initializedFlowKey = flowKey;
    this.initializedTableId = tableId;
  }

  /**
   * QUI-1224 — reabrir el mismo cobro toma el tipo de venta tocado en el
   * encabezado, aunque sea el que ya estaba marcado: tocarlo es elegirlo.
   */
  private applyHeaderEntrega(): void {
    const choice = this.headerEntrega();
    const changed = choice !== this.entregaChoice();
    if (choice === null || (!changed && this.entregaPicked())) return;
    if (this.effectiveMode() === 'edit' || this.isReservation()) return;
    if (changed) this.entregaTouched.set(true);
    this.seededEntrega = choice;
    this.entregaChoice.set(choice);
    this.entregaPicked.set(true);
    // El cobro abre en lo primero que falte, no en la pregunta ya respondida.
    this.autoAdvancePending.set(true);
  }

  /** Resets child/shell state after success or when a genuinely new checkout replaces the current one. */
  private resetState(keepSellerCode = false): void {
    this.withholdingCertificate.clearPending();
    if (!keepSellerCode) this.sellerCode.clear();
    this.lastReservationLocation = null;
    this.cobroExpanded.set(false);
    this.autoAdvancePending.set(true);
    this.quickSaleArmed.set(false);
    this.currentStep.set(0);
    this.clienteSubStep.set(0);
    this.pickedMethodId.set(null);
    this.deliveryDetailsOpen.set(false);
    this.seededEntrega = 'llevar';
    this.entregaChoice.set('llevar');
    this.entregaTouched.set(false);
    this.entregaPicked.set(false);
    this.clientePicked.set(false);
    this.closeCustomerQuickEdit();
    this.deliveryIdentityPending.set(false);
    this.pendingDeliveryCustomerId.set(null);
    this.userOverrideAnonymous.set(null);
    this.saleBeforeForced = null;
    // QUI-737 (B.4) — limpiar el alias para la próxima venta.
    this.customerAlias.set('');
    this.showCustomerError.set(false);
    this.submittingDraft.set(false);
    // CP-POS-MODAL-SCOPE-001 / Phase F.10 — drop the post-edit payment mode
    // override after a successful finalization so the NEXT sale starts in
    // whatever mode the parent binds (not stuck in the implicit 'create-payment'
    // from the previous edit-then-cobrar transition).
    this.postEditPaymentMode.set(false);
    this.suppressAutoExecute.set(false);
    this.syncAnonymousSaleState();
    // Remount the projected content so the child components (collector,
    // shipping-step, consumo-step) drop their internal state for the next sale.
    this.contentEpoch.update((n) => n + 1);
    this.initializedFlowKey = undefined;
    this.initializedTableId = undefined;
    this.emptyCartBoundary = false;
  }

  // ── Stepper navigation (non-blocking) ────────────────────────────────────
  goToStep(index: number): void {
    if (index < 0 || index >= this.stepKeys().length) return;
    // A reservation decides its own lane: its hidden Pedido section is never a destination.
    if (this.isReservation() && this.stepKeys()[index] === 'entrega' && this.stepKeys().length > 1) {
      index = this.stepKeys().indexOf('entrega') + 1;
    }
    this.autoAdvancePending.set(false);
    const block = this.scheduledBlockIndex();
    if (block >= 0 && index > block) {
      // Pedido programado incompleto: no se pasa del paso que falta; se lleva
      // allí al cajero y se muestra qué falta.
      this.scheduledOrders.showValidation.set(true);
      if (!this.scheduledHasCustomer()) this.showCustomerError.set(true);
      if (this.currentStep() < block) this.currentStep.set(block);
      return;
    }
    this.currentStep.set(index);
  }

  /** Lane of a reservation: home → domicilio, shop → keeps the lane unless it was domicilio. */
  private applyReservationLane(loc: 'home' | 'shop'): void {
    const next: EntregaChoice =
      loc === 'home' ? 'enviar' : this.entregaChoice() === 'enviar' ? 'llevar' : this.entregaChoice();
    this.seededEntrega = next;
    this.entregaChoice.set(next);
    this.entregaPicked.set(true);
  }

  /**
   * Índice del primer paso que el pedido programado no deja abandonar: Cliente
   * sin cliente o sin día/franja. -1 cuando no bloquea.
   */
  private scheduledBlockIndex(): number {
    if (!this.scheduledActive()) return -1;
    const keys = this.stepKeys();
    if (!this.scheduledOrders.hasSlot()) return keys.indexOf('entrega');
    if (!this.scheduledHasCustomer()) return keys.indexOf('cliente');
    return -1;
  }

  /**
   * Cliente del pedido programado (S1). Justo después de resolver el selector el
   * cliente aún no llegó por el input `cartState`, así que ese avance puntual lo
   * da por bueno.
   */
  private scheduledHasCustomer(): boolean {
    return !!this.cartState()?.customer || this.customerResolvedPending;
  }

  /** Wizard: advance one top-level step (no-op past the last; state is preserved). */
  nextStep(): void {
    this.goToStep(this.currentStep() + 1);
  }

  /**
   * Footer "Siguiente" handler. Drives the mandatory sub-flows so NO required
   * step advances while incomplete, flashing in the UI what is missing instead
   * of jumping ahead:
   *  - Cliente (con-cliente): Tipo → Cliente → (delivery) Dirección. A customer
   *    is required for delivery before the Dirección sub-step, and también para
   *    salir del sub-paso Cliente cuando {@link customerRequired} (QUI-561); a
   *    valid address (with phone) is required before leaving Dirección.
   *  - Envío: a shipping method + address/cost must satisfy `canConfirm()`
   *    before reaching Cobro.
   * Every other step advances normally.
   */
  attemptNextStep(opts?: { source?: 'arrows' | 'enter' | 'button' }): void {
    const key = this.currentStepKey();

    // ── Entrega: avance validado — nunca salta fulfillment/mesa ─────────────
    if (key === 'entrega') {
      // Nada elegido todavía: «Continuar» no elige por el cajero.
      if (!this.entregaPicked()) {
        this.focusActiveStepSoon();
        return;
      }
      this.advanceEntrega();
      return;
    }

    // Cliente sin elegir: con «Consumidor final» marcado de entrada,
    // «Continuar»/Enter es la acción explícita que lo confirma y sigue; sin
    // nada marcado no se avanza solo.
    if (key === 'cliente' && !this.clienteChosen() && this.clienteSubStep() === 0) {
      if (this.anonymousPreselected()) {
        this.onSelectSaleMode('anonymous');
        return;
      }
      this.focusActiveStepSoon();
      return;
    }

    // ── Cliente: sub-flujo obligatorio (Tipo → Cliente) ──────────
    if (key === 'cliente' && !this.isAnonymousSale()) {
      const sub = this.clienteSubStep();
      // Tipo → Cliente (con-cliente ya elegido en este sub-paso).
      if (sub === 0) {
        this.goToClienteSubStep(1);
        return;
      }
      // Cliente
      if (sub === 1) {
        // QUI-737 (B.4) — sub-paso "Alias": falta el texto del alias.
        if (this.saleMode() === 'alias') {
          if (!this.customerAlias().trim()) {
            this.showCustomerError.set(true);
            return;
          }
          // CP-pos-customer-stale (F-007, decisión humana: el alias gana) —
          // alias confirmado con cliente en carro: desvincular al cliente para
          // no facturarle a A mostrando B (igual que el editor, que nulifica).
          if (this.cartState()?.customer) {
            this.customerCleared.emit();
          }
          // El alias queda confirmado; la dirección de domicilio se captura aquí.
          this.advanceAfterCliente();
          return;
        }
        // QUI-723 — Sub-step unificado: si no hay cliente seleccionado, el
        // botón "Siguiente" dispara find-or-create desde el formulario del
        // sub-step. Solo avanzamos cuando `resolveIfNeeded()` confirma éxito;
        // si el form está vacío o el backend rechaza, el selector muestra un
        // toast y el sub-step queda visible para que el cajero corrija.
        // CP-pos-customer-stale (F-003) — con cliente en carro Y formulario
        // diligenciado, el cajero está reemplazando A por B: hay que resolver
        // primero en vez de avanzar con el A stale.
        if (
          !this.cartState()?.customer ||
          this.customerSelector()?.hasFormIdentifiers()
        ) {
          const selector = this.customerSelector();
          if (!selector) {
            // Sin referencia al selector (¿modal cerrado a mitad del flujo?):
            // caemos al fallback legacy para no dejar al cajero trabado.
            this.flagMissingCustomer();
            return;
          }
          selector
            .resolveIfNeeded()
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe((resolved) => {
              if (!resolved) return; // toast ya emitido por el selector.
              if (!this.addressInCliente()) {
                this.customerResolvedPending = true;
                try {
                  this.autoAdvanceTo(this.currentStep() + 1);
                } finally {
                  this.customerResolvedPending = false;
                }
              }
            });
          return;
        }

        // Cliente ya seleccionado → avanzamos.
        this.advanceAfterCliente();
        return;
      }
      this.nextStep();
      return;
    }

    // ── Envío: sub-wizard de envío (Método → [Dirección] → Costo) ───────────
    if (key === 'envio') {
      const ship = this.shippingStep();
      if (!ship) {
        this.nextStep();
        return;
      }
      if (!ship.attemptNextSubStep()) {
        return;
      }
      if (this.effectiveMode() === 'edit') {
        const error = ship.editorValidationError();
        if (error) {
          this.toastService.error(error);
          return;
        }
      } else if (!ship.canConfirm()) {
        ship.flashValidation();
        return;
      }
      this.nextStep();
      return;
    }

    // ── Cobro: conduce el sub-wizard del collector (Forma → Método → Monto)
    // antes de saltar al siguiente paso mayor. Cuando Cobro es intermedio
    // (Consumo → Cobro → Cliente, ventas anónimas permitidas) sin esto
    // "Siguiente" saltaba directo a Cliente omitiendo Método y Monto (frames
    // a7mp1 / G0dg6). Cuando Cobro es el último paso (delivery o pickup con
    // cliente obligatorio) el footer solo llega aquí mientras
    // cobroNeedsAdvance(), y el nextStep() final es un no-op inofensivo. El paso
    // confirma el monto en el último sub-paso, cuyo amountConfirmed finaliza
    // (Cobro último) o avanza el paso mayor.
    if (key === 'cobro') {
      const pay = this.paymentStep();
      if (pay?.advanceSubStepOrConfirm()) return;
      // Modo crédito: no hay sub-wizard que avanzar; el último paso mayor es
      // Cobro. Si attemptNextStep llega aquí con crédito por click o Enter,
      // disparar el submit — mismo camino que el CTA "Crear Venta a Crédito"
      // del footer (defensa QUI-779). Por FLECHAS nunca: son navegación pura
      // (B.2) y el CTA terminal es exclusivo de Enter/click.
      if (pay?.mode() === 'credito') {
        if (opts?.source === 'arrows') return;
        this.onPrimaryConfirm();
        return;
      }
      this.nextStep();
      return;
    }

    this.nextStep();
  }

  /** Delivery details are captured beside the selected customer, not a step later. */
  private advanceAfterCliente(): void {
    if (this.returnToPedidoForDelivery()) return;
    if (this.addressInCliente() && !this.shippingStep()?.validateDetailsForCliente()) return;
    this.nextStep();
  }

  /**
   * AJUSTE 2 — domicilio o recogida elegidos con un clic sin cliente: el
   * cliente (o alias) se eligió en «Cliente». La dirección y la cotización
   * viven en «Pedido»: se vuelve allí y, en cuanto quedan listas, el panel
   * sigue solo hasta Cobro; si falta la dirección, el formulario queda a la
   * vista en «Pedido».
   */
  private returnToPedidoForDelivery(
    customerId: number | null = this.cartState()?.customer?.id ?? null,
  ): boolean {
    if (!this.unifiedDelivery() || this.currentStepKey() !== 'cliente') return false;
    const index = this.stepKeys().indexOf('entrega');
    if (index < 0) return false;
    this.showCustomerError.set(false);
    this.deliveryDetailsOpen.set(false);
    this.deliveryIdentityPending.set(true);
    this.pendingDeliveryCustomerId.set(customerId);
    this.deliveryAddressFocusPending.set(true);
    this.goToStep(index);
    this.tapAdvancePending.set('entrega');
    this.onSectionInteraction('entrega', { flashMissing: false, deferred: true });
    this.focusActiveStepSoon();
    return true;
  }

  /**
   * Falta el cliente en el sub-paso Cliente: enciende el aviso inline y lleva el
   * foco/viewport al primer campo inválido (útil cuando el operador dejó el
   * formulario de creación a medias). Único punto de aviso para las dos razones
   * de obligatoriedad — envío y {@link customerRequired} — porque un CTA que no
   * avanza sin decir por qué no cuenta como aviso.
   */
  private flagMissingCustomer(): void {
    this.showCustomerError.set(true);
    focusFirstInvalid(this.host);
  }

  /** Wizard: go back one sub-step or top-level step (no-op before the first; forward state preserved). */
  prevStep(): void {
    const key = this.currentStepKey();

    if (key === 'cobro') {
      if (this.paymentStep()?.attemptPrevSubStep()) {
        return;
      }
      this.goToStep(this.currentStep() - 1);
      return;
    }

    if (key === 'envio') {
      if (this.shippingStep()?.attemptPrevSubStep()) {
        return;
      }
      this.goToStep(this.currentStep() - 1);
      return;
    }

    if (key === 'cliente') {
      if (!this.isAnonymousSale() && this.clienteSubStep() > 0) {
        this.goToClienteSubStep(this.clienteSubStep() - 1);
        return;
      }
      this.goToStep(this.currentStep() - 1);
      return;
    }

    this.goToStep(this.currentStep() - 1);
  }

  /** Navigate by step key; no-op when the key is not part of the current flow. */
  private goToStepKey(key: string): void {
    const index = this.stepKeys().indexOf(key);
    if (index >= 0) this.goToStep(index);
  }

  // ── Footer actions ───────────────────────────────────────────────────────
  /**
   * CP-POS-MODAL-SCOPE-001 / Phase A.2 — single primary CTA handler that
   * routes by `mode()`:
   * - `create-draft`  → saveDraft (no payment, no editor).
   * - `edit`          → ordersService.updateOrderEditor (PUT /editor).
   * - `create-payment` / delivery → existing Cobro step path (kept verbatim).
   *
   * The legacy `onConfirm` continues to be called by template events that
   * need the payment-step flow only (delivery). We keep both methods on the
   * component so existing bindings keep working until the template is
   * migrated.
   */
  onPrimaryConfirm(): void {
    const mode = this.effectiveMode();
    if (mode === 'create-draft') {
      this.onSaveDraft();
      return;
    }
    if (mode === 'edit') {
      this.onUpdateEditor();
      return;
    }
    // create-payment (or any future mode): fall through to the payment-step
    // collector path. Existing semantics preserved.
    this.onConfirm();
  }

  /**
   * CP-POS-MODAL-SCOPE-001 / Phase A.2 — handler for `mode='edit'`. Calls
   * the canonical editor endpoint and emits `editorUpdated` with the fresh
   * Order. Cart re-hydration is the parent's responsibility.
   *
   * TODO(Phase C): wire idempotency_key + dedupe with concurrent pay.
   */
  private onUpdateEditor(): void {
    const state = this.cartState();
    const orderId = this.editingOrderId();
    if (!state || !(state.items?.length ?? 0)) {
      this.toastService.error(
        'El carrito está vacío; agrega productos antes de actualizar.',
      );
      return;
    }
    if (orderId == null) {
      this.toastService.error('No hay una orden seleccionada.');
      return;
    }

    // Phase A.2 minimal payload — Phase C will expand with coupon/promotion
    // recompute. For now we send items + customer_id only; the backend
    // returns the persisted Order, which we re-emit to the parent.
    //
    // CP-POS-MODAL-SCOPE-001 / Phase F.5 — full DTO coverage. The shell's
    // minimal payload omitted fields the backend needs (variant_id,
    // variant_sku, variant_attributes, description, tax_amount_item,
    // promotion_ids, coupon_code, idempotency_key, …). The cashier
    // experienced this as "Actualizar queda en carga infinita y nunca
    // se actualiza": the parent sets `loading=true` waiting for
    // `editorUpdated`, the PUT rejects with 400 on missing required
    // fields, the error branch never emits `editorUpdated`, the
    // spinner stays. We mirror the legacy `buildEditorRequest` shape
    // so the editor endpoint accepts the payload and returns the
    // fresh Order. The shell keeps the footer's own loading guard
    // (`submittingDraft`) and resets it in BOTH next AND error so
    // the cashier is never stuck.
    const stateAny = state as any;
    const pendingBookings = (stateAny?.pendingBookings ?? []) as Array<any>;
    const savedBookingId = (b: any): number => Number(b?.booking_id ?? b?.id) || 0;
    // QUI-1501 — una cita guardada va en una sola línea: la que ya es de otra
    // no se le presta a la línea del mismo servicio que no tiene cita.
    const takenBookingIds = new Set<number>(
      state.items.map((it: any) => savedBookingId(it.booking)).filter((id) => id > 0),
    );
    const findBooking = (item: any) => {
      if (item.booking) return item.booking;
      const productId =
        typeof item.product?.id === 'number'
          ? item.product.id
          : Number(item.product?.id);
      const variantId = item.variant_id ?? null;
      const found = pendingBookings.find(
        (b: any) =>
          b.product_id === productId &&
          (variantId == null || b.product_variant_id == null || b.product_variant_id === variantId) &&
          !takenBookingIds.has(savedBookingId(b)),
      );
      if (savedBookingId(found) > 0) takenBookingIds.add(savedBookingId(found));
      return found;
    };
    /** CP-POS-SVC-BOOKING-001 — build the atomic booking
     *  block for a cart line. Returns undefined when the line has no
     *  pending booking, so the editor payload omits the field and the
     *  backend doesn't try to insert a row.
     *
     *  The backend's `UpdateOrderEditorItemBookingDto` whitelists only:
     *  booking_id, provider_id, date, start_time, end_time, notes,
     *  service_location_type.
     */
    const buildBooking = (it: any): any => {
      const b = findBooking(it);
      if (!b) return undefined;
      const parsedBookingId = Number(b.booking_id ?? b.id);
      return {
        booking_id: Number.isFinite(parsedBookingId) && parsedBookingId > 0 ? parsedBookingId : undefined,
        provider_id: b.provider_id ? Number(b.provider_id) : null,
        date: b.date,
        start_time: b.start_time,
        end_time: b.end_time,
        notes: b.notes ?? '',
        service_location_type: b.service_location_type === 'home' ? 'home' : 'shop',
      };
    };
    const items = state.items.map((it: any) => {
      const booking = buildBooking(it);
      // Hydrated custom lines carry a local `custom-<uuid>` cart id, not a
      // catalog product id. The editor DTO accepts only positive integer
      // product_id values; sending that synthetic string rejects the entire
      // reopened order with SYS_VALIDATION_001 before the cashier can charge.
      const productId = Number(it.product?.id);
      return {
        item_type: it.itemType ?? 'product',
        product_id:
          it.itemType !== 'custom' && Number.isSafeInteger(productId) && productId > 0
            ? productId
            : undefined,
        product_variant_id: it.variant_id ?? null,
        product_name: it.product?.name ?? '',
        product_sku: it.product?.sku ?? null,
        variant_sku: it.variant_sku ?? null,
        variant_attributes: it.variant_attributes ?? null,
        // Hotfix G — the note travels in `notes` (always, '' clears it) and is
        // no longer copied into `description`, same as `pos.component.ts`.
        description: it.description ?? null,
        notes: String(it.notes ?? '').trim(),
        quantity: Number(it.quantity ?? 1),
        unit_price: Number((it.unitPrice ?? 0).toFixed(2)),
        final_unit_price: Number(
          (it.finalPrice ?? it.unitPrice ?? 0).toFixed(2),
        ),
        total_price: Number((it.totalPrice ?? 0).toFixed(2)),
        // F-003 (C.8, blocker) — dividir por el multiplicador de línea antes
        // de mandarlo: sin esto el editor lo vuelve a multiplicar por
        // `priceUnitsQty` en las líneas sin `product_id` (custom/servicio) y
        // dobla el IVA (mismo defecto que atacaba F-003 en `pos.component.ts`).
        tax_amount_item: (() => {
          const lineUnits = resolveLineUnits(it);
          const taxAmount = Number(it.taxAmount ?? 0);
          return taxAmount > 0 && lineUnits > 0
            ? Number((taxAmount / lineUnits).toFixed(2))
            : 0;
        })(),
        tax_rate: typeof it.taxRate === 'number' ? it.taxRate : undefined,
        tax_category_id: it.taxCategoryId ?? undefined,
        applied_price_tier_id: it.applied_price_tier_id ?? undefined,
        ...scannedBarcodeOf(it),
        ...weightPayload(it),
        // QUI-1357 — motivo del cambio de precio, igual que `pos.component.ts`.
        ...(it.isPriceOverridden === true && it.priceOverrideReason
          ? { price_override_reason: it.priceOverrideReason }
          : {}),
        ...(booking ? { booking } : {}),
      };
    });
    const customer = state.customer;

    // Idempotency key per edit attempt (defense-in-depth vs double-clicks
    // and network retries; first call wins, retries get the cached Order).
    const idempotencyKey = `editor:${orderId}:${Date.now()}`;

    // F-FLETE — bloque de envío. Ver {@link buildEditorShippingPayload}: la
    // fuente de verdad por defecto es el snapshot de la ORDEN, no lo que el
    // paso de Envío auto-preseleccione.
    const { payload: shippingPayload, warning: shippingWarning, error: shippingError } =
      this.buildEditorShippingPayload(state);
    if (shippingError) {
      this.toastService.error(shippingError);
      const stepIndex = this.stepKeys().indexOf('envio');
      if (stepIndex >= 0) this.currentStep.set(stepIndex);
      return;
    }

    this.submittingDraft.set(true);
    this.ordersService
      .updateOrderFromEditor(String(orderId), {
        items,
        // QUI-737 (B.4) — el alias y el cliente son mutuamente excluyentes
        // (CHECK orders_customer_xor_alias). En modo alias mandamos el alias y
        // customer_id null, nunca ambos; el @Transform del DTO colapsa '' o un
        // string en blanco a undefined para no persistir una línea vacía.
        customer_id: this.saleMode() === 'alias' ? null : (customer?.id ?? null),
        customer_alias: this.saleMode() === 'alias' ? (this.customerAlias() || undefined) : undefined,
        notes: state.notes || undefined,
        internal_notes: state.internalNotes || undefined,
        promotion_ids: (state.appliedDiscounts ?? [])
          .map((d: any) => d.promotion_id)
          .filter((id: any) => typeof id === 'number'),
        // `null` = sin código: si se omite, el servidor conserva el que la orden tenía.
        coupon_code: state.appliedCoupon?.code ?? null,
        idempotency_key: idempotencyKey,
        ...shippingPayload,
      } as any)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          const order = res?.data ?? res?.order ?? res;
          this.submittingDraft.set(false);
          this.editorUpdated.emit(order);
          this.toastService.success('Orden actualizada correctamente');
          // F-FLETE — un "actualizada correctamente" a secas era justamente
          // lo que ocultaba que el envío se había perdido. Cuando el envío de
          // la orden NO se pudo reconstruir en el wizard y sólo se preservó,
          // el cajero se entera por un aviso explícito, no por el silencio.
          if (shippingWarning) {
            this.toastService.warning(shippingWarning, 'Envío conservado');
          }
          // Antes de pasar a Cobro: aquí se pediría el total, no lo que falta.
          const blocker = returnedMoneyBlocker(order);
          if (blocker) {
            this.toastService.error(blocker);
            return;
          }
          // CP-POS-MODAL-SCOPE-001 / Phase F.10 — after a successful PUT /editor
          // the cashier must be able to Cobrar without leaving the shell. Flip
          // the mode so the primary CTA relabels from "Actualizar" to "Cobrar"
          // and onPrimaryConfirm routes through the payment-step collector
          // (POST flow/pay) instead of running PUT /editor again. The shell
          // stays open; resetState / close happens after the actual pay.
          // Note: setting `mode` triggers an effect that resets currentStep to
          // 0; queueing the step-jump in a microtask runs it AFTER the effect
          // so the cashier lands on the Cobro step (not back at Cliente).
          this.postEditPaymentMode.set(true);
          this.suppressAutoExecute.set(true);
          queueMicrotask(() => {
            const idx = this.stepKeys().indexOf('cobro');
            // The panel may have closed right after the save.
            if (idx < 0 || this.destroyRef.destroyed) return;
            this.currentStep.set(idx);
            // «Actualizar» just became «Cobrar» in the same place: a click
            // that trails the save must not pay the order.
            this.holdRegister('auto');
          });
        },
        error: (err: any) => {
          // Always reset the loading guard so the cashier is not stranded on
          // a spinner forever. The parent also has its own `loading` flag; if
          // the PUT fails, the parent never sees `editorUpdated`, so we emit
          // a no-op `editorUpdated` with `null` to let the parent reset its
          // own state in `onEditorUpdated`.
          this.submittingDraft.set(false);
          this.toastService.error(
            err?.error?.message ?? err?.message ?? 'No se pudo actualizar la orden',
          );
          this.editorUpdated.emit(null);
        },
        // CP-POS-MODAL-SCOPE-001 / Phase F.12 — guarantee the loading guard
        // is released even if neither `next` nor `error` fires (empty 200
        // body, observable complete without next, request cancelled). Without
        // this the cashier sees an infinite spinner after the second edit.
        complete: () => this.submittingDraft.set(false),
      });
  }

  /** Only an intentional, valid shipping edit may overwrite the order snapshot.
   * Omitting every shipping key means preserve (sending the old cost by itself
   * would trigger backend re-quotation). Navigation is never an edit.
   */
  private buildEditorShippingPayload(state: CartState): {
    payload: Record<string, unknown>;
    warning: string | null;
    error?: string;
  } {
    const preserved = state.shippingContext ?? null;
    const choice = this.entregaChoice();
    const customerChanged = preserved?.customerId !== undefined &&
      preserved.customerId !== (state.customer?.id ?? null);
    if (customerChanged && preserved?.shippingAddressId && choice !== 'enviar') {
      return { payload: {}, warning: null,
        error: 'Cambiaste el cliente. Selecciona Enviar y una dirección guardada de este cliente antes de actualizar.' };
    }
    // An explicit fulfillment change remains supported independently of shipping.
    if (this.entregaTouched() && choice !== 'enviar') {
      return {
        payload: {
          delivery_type: choice === 'mesa' ? 'dine_in' : 'direct_delivery',
          shipping_cost: 0,
        },
        warning: null,
      };
    }
    const ship = this.shippingStep();
    if (choice === 'enviar') {
      if (customerChanged && !ship) {
        return { payload: {}, warning: null,
          error: 'Cambiaste el cliente. Selecciona una dirección de este cliente en Envío antes de actualizar.' };
      }
      // Legacy POS pickup without a shipping method is still an existing order,
      // not a fresh shipping choice. Preserve it until the cashier edits Envío.
      if (preserved?.deliveryType === 'pickup' && !hasShipmentContext(preserved) &&
          !ship?.hasShippingChanges()) {
        return { payload: {}, warning: null };
      }
      const error = ship?.editorValidationError();
      if (error) return { payload: {}, warning: null, error };
      const newShipping = !hasShipmentContext(preserved) &&
        preserved?.deliveryType !== 'home_delivery' &&
        preserved?.deliveryType !== 'pickup' && !preserved?.shippingAddressId;
      if (ship?.hasShippingChanges() || newShipping) {
        const context = ship?.buildShippingContext();
        if (!context) return { payload: {}, warning: null, error: 'Completa la configuración de envío antes de actualizar.' };
        return {
          payload: {
            delivery_type: context.deliveryType,
            ...(context.shippingAddressId != null
              ? { shipping_address_id: context.shippingAddressId }
              : {}),
            shipping_method_id: context.shippingMethodId,
            ...(context.shippingRateId != null
              ? { shipping_rate_id: context.shippingRateId }
              : {}),
            shipping_cost: context.shippingCost,
            ...(context.manualCostOverride && context.manualShippingPrice != null
              ? { manual_shipping_price: context.manualShippingPrice }
              : {}),
            ...(context.manualCostOverride && context.manualShippingReason
              ? { manual_shipping_reason: context.manualShippingReason }
              : {}),
          },
          warning: null,
        };
      }
    }
    return { payload: {}, warning: ship?.preservationWarning() ?? null };
  }

  onConfirm(): void {
    // pickup (B1): the Cobro step self-executes (autoExecute=true). The payment
    // step is a single section: `requestSubmit` names what is missing when the
    // gate is closed and charges otherwise, in the SAME click.
    if (this.effectiveIntent() !== 'delivery') {
      this.paymentStep()?.requestSubmit();
      return;
    }

    // delivery: shipping must be valid first (navigation is non-blocking).
    const ship = this.shippingStep();
    if (!ship?.canConfirm()) {
      if (this.unifiedDelivery() && this.showShippingNotice() && !ship?.isCalculatingShipping()) {
        // pos-envio-flujo — el envío se resuelve en el aviso de Cobro.
        this.goToStepKey('cobro');
        this.flashShippingNotice();
        return;
      }
      this.goToStepKey(this.shippingSectionKey());
      if (this.unifiedDelivery()) this.flashMissingInSection('entrega');
      ship?.flashValidation();
      return;
    }
    if (this.shippingBlocksCharge()) {
      // Precio a mano pedido y sin valor escrito: el aviso de Cobro lo pide.
      this.goToStepKey('cobro');
      this.flashShippingNotice();
      return;
    }

    // Cobro is the LAST delivery step and runs deferred (autoExecute=false): the
    // collector emits paymentReady → onPaymentReady → shippingStep.execute(submit).
    // For cash_on_delivery the collector still emits a submit (its method carries
    // the store_payment_method_id); the backend processor returns 'pending'.
    const pay = this.paymentStep();
    if (!pay?.canSubmit()) {
      // QUI-561: simétrico al gate de envío de arriba. Volver al paso Cobro sin
      // decir qué falta deja al cajero adivinando; el collector ya sabe nombrar
      // el faltante, solo hay que pedírselo.
      this.goToStepKey('cobro');
      pay?.flashValidation();
      return;
    }
    pay.requestSubmit();
  }

  /** Deferred-payment channel from the Cobro step (delivery pay-now). */
  onPaymentReady(submit: PaymentSubmit): void {
    this.shippingStep()?.execute(submit);
  }

  /**
   * Bubbled from the Cobro step when the operator confirms the Monto via the
   * collector's in-panel "Aceptar". The collector already collapsed the amount
   * cards with the green one-shot fill (~420ms). We wait for that animation to
   * finish, then finalize (Cobro es el último paso: delivery, o pickup con
   * {@link customerRequired}) o avanza al siguiente paso mayor (Cobro intermedio).
   * La decisión se toma por {@link isLastStep}, así que sigue siendo correcta en
   * las cuatro variantes de orden documentadas en {@link steps}.
   * setTimeout is zoneless-safe: the signal writes inside onConfirm/attemptNextStep
   * schedule change detection through the signal graph.
   */
  onAmountConfirmed(): void {
    // S9: no timer. The old 420 ms retry raced the payment step's own lock and
    // swallowed the first «Cobrar»; the payment step now guards against a
    // double charge itself (`processing()`), so this runs in the same click.
    if (this.isLastStep()) {
      this.onConfirm();
    } else {
      // The amount is already confirmed inside the collector: move on without
      // re-entering the payment sub-wizard.
      this.nextStep();
    }
  }

  /** Re-emit the Envío step result to the parent (POS). */
  onShippingCompleted(shippingData: any): void {
    this.withholdingCertificate.finishSale(
      shippingData?.order?.id,
      this.saleWithholding() > 0,
    );
    this.shippingCompleted.emit(shippingData);
    // Successful finalization → leave the shell pristine for the next open.
    this.resetState();
  }

  // ── Cliente sub-wizard navegación (presentacional; QUI-482) ──────────────
  /**
   * Salta el sub-wizard de Cliente a un sub-paso (clamp al rango). Presentacional:
   * volver a un sub-paso anterior NO resetea cliente/dirección — el estado vive en
   * `cartState().customer` / `capturedAddress` / `addressValid`; el colapso solo
   * cambia el índice activo.
   */
  goToClienteSubStep(index: number): void {
    const max = Math.max(0, this.clienteSubSteps().length - 1);
    this.clienteSubStep.set(Math.min(Math.max(index, 0), max));
    // Moving between sub-steps clears the flashed "falta cliente" hint.
    this.showCustomerError.set(false);
  }

  /**
   * Tipo de venta (sub-paso Tipo) — TRI-STATE (QUI-737 B.4):
   *  - "Venta Anónima" (clic) → la fija y avanza por {@link onSectionInteraction}
   *    (R3: un clic basta). Con flechas solo la selecciona.
   *  - "Venta con nombre o referencia" (alias) estando YA en alias → avanza.
   *    De otro modo fija alias y va al sub-paso "Alias" (captura del texto).
   *  - "Con Cliente" → contrae Tipo y avanza al sub-paso Cliente (Buscar).
   *
   *  Round 3 MAJOR #4 — refuse anonymous when the policy requires one: a
   *  silent flip of the flag would just produce a `POS_CUSTOMER_REQUIRED_001`
   *  on submit. Treat the call as a no-op (the UI also hides the option via
   *  {@link canBeAnonymous}, but defending here keeps the invariant under any
   *  caller — including keyboard shortcuts or tests).
   */
  onSelectSaleMode(
    mode: 'anonymous' | 'alias' | 'customer',
    source: 'click' | 'arrows' = 'click',
  ): void {
    this.autoAdvancePending.set(false);
    this.clientePicked.set(true);
    if (mode === 'anonymous') {
      // Round 8 — `pos.allow_anonymous_sales=true` is the POS-side escape
      // hatch: even when `checkout.require_customer_data=true` (which
      // governs ecommerce + electronic invoicing), the cashier may sell
      // without a customer from the POS. Mirror the backend gate: refuse
      // anonymous ONLY when the policy forbids it AND the POS flag is off.
      if (this.customerRequiredByPolicy() && !this.allowAnonymousSales()) {
        // Policy forbids anonymous AND POS doesn't allow it — force Con Cliente.
        this.toggleAnonymousSale(false);
        this.goToClienteSubStep(1);
        return;
      }
      if (!this.isAnonymousSale()) {
        this.toggleAnonymousSale(true);
        this.goToClienteSubStep(0);
      }
      // 4b — sin la tarjeta del cliente (y su «Quitar cliente»), elegir
      // «Consumidor final» con un clic es quitar el cliente de la venta.
      if (source === 'click' && this.cartState()?.customer) this.onCustomerCleared();
      // R3: el clic en «Consumidor final» deja el Cliente resuelto; con
      // flechas solo se mueve la selección.
      if (source === 'click') this.onSectionInteraction('cliente');
      return;
    }

    if (mode === 'alias') {
      // Re-clic en alias ya activo → avanza el wizard (alias tiene [Tipo, Alias]).
      // Con el campo del alias ya a la vista (4b), el clic no hace nada más.
      if (this.saleMode() === 'alias') {
        if (this.clienteSubStep() === 0) this.attemptNextStep();
        return;
      }
      this.userOverrideAnonymous.set(false);
      this.saleMode.set('alias');
      if (this.cartState()?.customer) this.customerCleared.emit();
      this.goToClienteSubStep(1); // sub-paso Alias (input)
      return;
    }

    // 'customer' — Rafael 15:21: un clic abre de una vez el buscador, también
    // cuando ya hay un cliente (para cambiarlo), sin pasar por su tarjeta.
    this.toggleAnonymousSale(false);
    if (source === 'click' && this.cartState()?.customer) this.customerPickerOpen.set(true);
    this.goToClienteSubStep(1);
  }

  /**
   * CP-POLLO-ARABE-727 F.1 — navegación por teclado del radiogroup "Tipo de
   * venta". Los botones usan roving tabindex (0/-1); sin flechas, las opciones
   * no seleccionadas quedan inalcanzables por teclado (Enter re-selecciona la
   * actual). Mismo patrón que `product-type-chip-filter`: ArrowLeft/Right
   * cíclico sobre los modos disponibles (anonymous si canBeAnonymous, alias si
   * canBeAlias, customer siempre).
   */
  onSaleTypeKeydown(event: KeyboardEvent): void {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const modes: Array<'anonymous' | 'alias' | 'customer'> = [];
    // Anónimo sigue bloqueado en domicilio; alias sí puede crear dirección.
    if (this.canBeAnonymous() && !this.anonymousBlockedByDelivery()) {
      modes.push('anonymous');
    }
    if (this.canBeAlias()) {
      modes.push('alias');
    }
    modes.push('customer');
    if (modes.length <= 1) return;
    const base = modes.indexOf(this.saleMode());
    const idx = base === -1 ? 0 : base;
    const next =
      event.key === 'ArrowRight'
        ? (idx + 1) % modes.length
        : (idx - 1 + modes.length) % modes.length;
    this.onSelectSaleMode(modes[next], 'arrows');
    // Roving focus: the checked radio takes the focus (when it is still
    // on screen), so the next Enter acts on the option just chosen.
    const group = (event.currentTarget as HTMLElement | null)?.closest('[role="radiogroup"]');
    afterNextRender(
      () => group?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus(),
      { injector: this.injector },
    );
  }

  /**
   * CP-POS-CHECKOUT-KEYBOARD — matriz explícita paso × tecla del modal de pago.
   *
   * - Flechas (→/↓ adelante, ←/↑ atrás) = navegación pura: NUNCA disparan un
   *   submit, ni siquiera en el CTA terminal (allí son no-op).
   * - Enter = acción primaria del contexto: avanzar, confirmar monto o
   *   cobrar/guardar. Es la ÚNICA tecla que dispara el CTA terminal.
   * - Los bloqueos no se saltan: todo avance pasa por `attemptNextStep` /
   *   `onPrimaryConfirm`, que destellan lo que falta.
   * - Enter en el buscador de Cliente lo atiende el buscador (ADENDA 6): elige
   *   la línea resaltada o, si el texto aún no se buscó, busca. Nunca salta el
   *   paso: sin resultados no pasa nada (no hay cliente por defecto).
   * - R7: escucha en `document` para que una tecla con el foco perdido en
   *   `body` (panel recién ocultado) siga llegando al panel abierto. Un Enter
   *   sostenido (`repeat`) nunca avanza ni cobra dos veces.
   */
  @HostListener('document:keydown', ['$event'])
  onShellKeydown(event: KeyboardEvent): void {
    if (!this.isOpen() || event.defaultPrevented) return;
    if (isOutsideShell(event.target, this.host.nativeElement)) return;
    // El selector de habitación vive dentro del checkout: sus teclas (Enter en
    // la búsqueda) no deben disparar el cobro de la venta por detrás.
    if (
      this.roomChargeOpen() ||
      (event.target as HTMLElement | null)?.closest?.('app-room-charge-modal')
    ) {
      return;
    }
    // Stitch 11b (5): corrección de la trampa de Tab ANTES del guard de
    // procesamiento — el foco debe envolverse aunque el footer esté
    // deshabilitado. Corre antes del listener de document del modal (se
    // registra al crear el shell), así que el wrap visible gana siempre.
    if (event.key === 'Tab') {
      this.trapTabToVisible(event);
      return;
    }
    // QUI-1255 — con la edición rápida abierta, Escape la cierra y el resto de
    // teclas (Enter/flechas) se quedan dentro del formulario sin avanzar ni cobrar.
    // `stopImmediatePropagation`: el Escape de `app-modal` también escucha en
    // `document` (se registra después que este) y `stopPropagation` no lo frena;
    // sin esto la misma tecla cerraba «Finalizar venta» con la edición a medias.
    if (this.customerQuickEditOpen()) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        // Con el guardado en vuelo, igual que su «Cancelar»: cerrar destruiría
        // el formulario y la venta no recibiría lo que ya quedó en la base.
        if (!this.customerQuickEditForm()?.saving()) this.closeCustomerQuickEdit();
      }
      return;
    }
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName;
    if (event.repeat && event.key === 'Enter' && tag !== 'TEXTAREA') {
      event.preventDefault();
      return;
    }
    if (this.footerProcessing()) return;
    const editable = isTextEntryTarget(target);

    // Cualquier tecla del cajero (salvo modificadores) es una decisión propia:
    // el auto-avance diferido de R3 ya no aplica.
    const isModifier = ['Shift', 'Control', 'Alt', 'Meta'].includes(event.key);
    if (!isModifier) {
      this.tapAdvancePending.set(null);
      this.lastInputWasPointer = false;
    }

    // R7 — venta rápida: el Enter que abrió el panel fue el 1; este (2) acepta
    // los valores por defecto y muestra qué se cobrará; el siguiente (3) cobra.
    // Solo Enter (nunca una flecha) y solo la venta por defecto califican; en
    // cualquier otro caso Enter conserva su significado de «aceptar y avanzar».
    const isQuickSaleKey =
      event.key === QUICK_SALE_KEY &&
      !editable &&
      !target?.closest?.('button') &&
      !target?.closest?.('app-pos-customer-selector app-inputsearch');
    if (isQuickSaleKey && (this.quickSaleEligible() || this.quickSalePreparing())) {
      event.preventDefault();
      if (!this.quickSaleArmed()) {
        this.quickSaleArmed.set(true);
      } else if (this.quickSaleEligible() && !this.registerHeld(event)) {
        this.quickSaleArmed.set(false);
        this.onPrimaryConfirm();
      }
      // Armed while the methods still load: stays armed, charges nothing and
      // flags no error; the hint says it is getting ready.
      return;
    }
    if (!isModifier) this.quickSaleArmed.set(false);

    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      // En campos editables las flechas mueven el caret, no navegan.
      if (editable) return;
      event.preventDefault();
      // Una flecha en la sección final nunca cobra (B.2): solo avanza
      // secciones. La venta rápida (solo con Enter) se resuelve arriba.
      if (!this.isLastStep() || this.cobroNeedsAdvance()) {
        this.continueByCashier('arrows');
      }
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      if (editable) return;
      event.preventDefault();
      this.prevStep();
      this.focusActiveStepSoon();
      return;
    }
    if (event.key === 'Enter') {
      if (tag === 'TEXTAREA') return;
      // CP-pos-checkout-enter-focus — Enter sobre un SELECT nativo abre/cierra
      // el desplegable (ej. cuenta bancaria): no avanzar, no cobrar y SIN
      // preventDefault para no romper la interacción nativa.
      if (tag === 'SELECT') return;
      // Un Enter sobre un botón ya dispara su click nativo: no duplicar.
      if (target?.closest?.('button')) return;
      // ADENDA 6: el buscador de Cliente atiende su Enter (elige la línea
      // resaltada); si llega aquí, nunca avanza el paso.
      if (target?.closest?.('app-pos-customer-selector app-inputsearch')) return;
      event.preventDefault();
      if (!this.isLastStep() || this.cobroNeedsAdvance()) {
        this.continueByCashier('enter');
        return;
      }
      // Mesa con Cobro opcional: el CTA visible es «Guardar en mesa y enviar
      // a cocina»; Enter hace eso, nunca cobra la cuenta por detrás.
      if (this.primaryCta().kind === 'save-table') {
        this.onPrimaryAction(event);
        return;
      }
      if (this.confirmDisabled()) {
        // CTA terminal bloqueado: nombrar lo que falta en vez de quedar mudo.
        const key = this.currentStepKey();
        if (key === 'cobro' && this.shippingBlocksCharge()) this.flashShippingNotice();
        else if (key === 'cobro') this.paymentStep()?.flashValidation();
        else if (key === 'envio') this.shippingStep()?.flashValidation();
        else this.onPrimaryConfirm();
        return;
      }
      if (this.registerHeld(event)) return;
      this.onPrimaryConfirm();
    }
  }

  /**
   * Stitch 11b (5) — wrap de Tab sobre focuseables VISIBLES del diálogo.
   *
   * El trap de `app-modal` (compartido, fuera de alcance) calcula primero/
   * último con `querySelectorAll` + `tabIndex !== -1`, que INCLUYE nodos con
   * `display:none`: en desktop su "último" es el CTA del footer móvil oculto,
   * así que tabular desde Siguiente no envuelve y el foco cae a BODY. Este
   * handler corre antes (burbuja en el host vs. document del modal) y envuelve
   * primero↔último visibles; el del modal resulta no-op porque el activo ya
   * cambió. Si el Tab nace en un diálogo anidado (ej. picker de mesa), se
   * cede: ese diálogo es dueño de su propio Tab.
   */
  private trapTabToVisible(event: KeyboardEvent): void {
    const root = this.host.nativeElement as HTMLElement | null;
    const target = event.target as HTMLElement | null;
    if (!root || !target) return;
    const shellDialog =
      (root.querySelector('[role="dialog"]') as HTMLElement | null) ?? root;
    const targetDialog = target.closest?.('[role="dialog"]');
    if (targetDialog && targetDialog !== shellDialog) return;
    const focusables = Array.from(
      shellDialog.querySelectorAll<HTMLElement>(
        'a[href],' +
          'button:not([disabled]),' +
          'input:not([disabled]),' +
          'select:not([disabled]),' +
          'textarea:not([disabled]),' +
          '[tabindex]:not([tabindex="-1"])',
      ),
    ).filter(
      (el) =>
        !el.hasAttribute('disabled') &&
        el.tabIndex !== -1 &&
        isRenderedVisible(el),
    );
    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (event.shiftKey) {
      if (active === first) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /**
   * Lleva el foco a la acción principal del paso abierto (ADR-4, R7/R8): la
   * opción ya elegida (Enter la confirma y avanza) o, en Cobro, el panel (Enter
   * lo atiende el shell). Corre tras el render, cuando `.step-hidden` ya
   * refleja la sección abierta, y después del foco inicial que `app-modal`
   * encola en un microtask al abrir; nunca roba el foco a un control del
   * propio panel donde el cajero ya está trabajando.
   */
  private focusActiveStepSoon(): void {
    afterNextRender(() => queueMicrotask(() => this.focusActiveStep()), { injector: this.injector });
  }

  private focusActiveStep(): void {
    const panel = this.host.nativeElement?.querySelector?.(
      '.checkout-main .step-panel:not(.step-hidden)',
    ) as HTMLElement | null;
    if (!panel) {
      // Ninguna sección abierta (mesa con Cobro opcional): la acción
      // principal es el CTA visible del pie.
      this.focusVisiblePrimaryCta();
      return;
    }
    const active = document.activeElement;
    if (active && active !== panel && panel.contains(active)) return;
    if (this.currentStepKey() === 'cobro' && this.paymentStep()?.focusSellerCode()) return;
    const choice = this.currentStepKey() === 'cobro'
      ? null
      : panel.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]:not([disabled])') ??
        panel.querySelector<HTMLElement>('[role="radio"]:not([disabled])');
    (choice ?? panel).focus({ preventScroll: true });
  }

  /**
   * Hotfix pos-cliente — «Pedido» espera la dirección del domicilio: el foco
   * va al primer campo vacío del formulario de dirección (la calle) y lo trae
   * a la vista. Si la dirección ya está completa (p. ej. se guardó al crear
   * el cliente) o el panel ya siguió a Cobro, no se toca nada.
   */
  private focusDeliveryAddress(): void {
    if (this.currentStepKey() !== 'entrega') return;
    const ship = this.shippingStep();
    if (!ship?.requiresAddress() || ship.deliveryDetailsComplete()) return;
    const root = this.host.nativeElement as HTMLElement | null;
    const inputs = Array.from(
      root?.querySelectorAll<HTMLInputElement>(
        '[data-testid="pedido-delivery"] app-address-form-fields input:not([disabled]):not([type="hidden"])',
      ) ?? [],
    ).filter((el) => isRenderedVisible(el));
    const target = inputs.find((el) => !el.value.trim()) ?? inputs[0];
    if (!target) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }

  private focusVisiblePrimaryCta(): void {
    const root = this.host.nativeElement as HTMLElement | null;
    const ctas = root?.querySelectorAll<HTMLButtonElement>(
      '[data-testid="pos-primary-cta"], [data-testid="pos-primary-cta-mobile"]',
    );
    const cta = Array.from(ctas ?? []).find((b) => !b.disabled && isRenderedVisible(b));
    cta?.focus({ preventScroll: true });
  }

  /** A tap or click is a decision of its own: the quick-sale Enter starts over. */
  @HostListener('pointerdown')
  onShellPointerDown(): void {
    this.quickSaleArmed.set(false);
    this.tapAdvancePending.set(null);
    this.lastInputWasPointer = true;
  }

  /**
   * Avance por teclado/click del paso Entrega: si la opción es mesa y no tiene
   * mesa seleccionada, abre el picker de mesa; en cualquier otro caso avanza.
   */
  private advanceEntrega(): void {
    if (this.unifiedDelivery()) {
      this.advanceUnifiedDelivery();
      return;
    }
    const step = this.entregaStep();
    const choice = this.entregaChoice();
    if (choice === 'mesa') {
      if (step && step.needsTable()) {
        step.openTablePicker.set(true);
        return;
      }
    }
    // ADENDA 6 — Enter/«Continuar» = el mismo avance que el clic (R3): salta
    // las secciones que ya están completas (Para llevar → Cobro). La edición
    // de orden del POS (deprecada, ADENDA-3 §9) conserva el avance de develop.
    if (this.effectiveMode() !== 'edit' && this.isSectionComplete('entrega')) {
      this.onSectionInteraction('entrega');
      return;
    }
    this.nextStep();
  }

  /**
   * pos-envio-flujo — «Continuar»/Enter en «Pedido» con envío: avanza si está
   * completo; si no, marca lo que falta (cliente → buscador; dirección →
   * formulario) y, si solo falta la cotización, avanza en cuanto llega.
   */
  private advanceUnifiedDelivery(): void {
    const ship = this.shippingStep();
    // Sin método no hay nada que avanzar: la lista de métodos está a la vista.
    if (!ship?.selectedShippingMethod()) return;
    if (!this.pedidoIdentityResolved()) {
      const selector = this.customerSelector();
      if (this.saleMode() !== 'alias' && selector?.hasFormIdentifiers()) {
        selector
          .resolveIfNeeded()
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe((resolved) => {
            if (!resolved) return;
            this.tapAdvancePending.set('entrega');
          });
        return;
      }
      // Sin cliente: el cliente se elige en «Cliente» (AJUSTE 2).
      this.onSectionInteraction('entrega');
      return;
    }
    if (ship.requiresAddress() && !ship.validateDetailsForCliente()) {
      this.deliveryDetailsOpen.set(true);
      return;
    }
    if (ship.isCalculatingShipping()) {
      this.tapAdvancePending.set('entrega');
      return;
    }
    this.onSectionInteraction('entrega');
  }

  /**
   * Rafael 15:46 — al abrir, si faltan datos, la columna principal reserva su
   * alto con un cuadro de carga (spinner tras 150 ms) y, al llegar, las
   * secciones entran con un fundido corto. Con los datos ya cargados se pinta
   * directo, sin cuadro ni animación.
   */
  private syncMainGate(open: boolean, loading: boolean): void {
    const gate = this.mainGate();
    if (!open) {
      this.clearMainGateTimers();
      if (gate !== 'idle') this.mainGate.set('idle');
      return;
    }
    if (gate === 'reveal' || gate === 'ready') return;
    if (!loading) {
      if (gate === 'idle') this.mainGate.set('ready');
      else this.revealMain();
      return;
    }
    if (gate !== 'idle') return;
    this.mainGate.set('waiting');
    this.mainSpinnerTimer = setTimeout(() => {
      this.mainSpinnerTimer = null;
      if (this.mainGate() === 'waiting') this.mainGate.set('spinner');
    }, MAIN_SPINNER_DELAY_MS);
    // Nunca retener el cobro: si algo no responde, se muestran las secciones
    // con sus propios estados de carga o error.
    this.mainLoaderMaxTimer = setTimeout(() => {
      this.mainLoaderMaxTimer = null;
      this.revealMain();
    }, MAIN_LOADER_MAX_MS);
  }

  private revealMain(): void {
    const gate = this.mainGate();
    if (gate !== 'waiting' && gate !== 'spinner') return;
    this.clearMainGateTimers();
    this.mainGate.set('reveal');
    this.mainRevealTimer = setTimeout(() => {
      this.mainRevealTimer = null;
      if (this.mainGate() === 'reveal') this.mainGate.set('ready');
    }, MAIN_REVEAL_MS);
    // El foco de apertura cayó sobre secciones ocultas: se repite al mostrarlas.
    this.focusActiveStepSoon();
  }

  private clearMainGateTimers(): void {
    if (this.mainSpinnerTimer) clearTimeout(this.mainSpinnerTimer);
    if (this.mainRevealTimer) clearTimeout(this.mainRevealTimer);
    if (this.mainLoaderMaxTimer) clearTimeout(this.mainLoaderMaxTimer);
    this.mainSpinnerTimer = null;
    this.mainRevealTimer = null;
    this.mainLoaderMaxTimer = null;
  }

  /**
   * Carga (o recarga tras un fallo) los métodos de la lista de «Pedido». Un
   * fallo queda visible con «Reintentar»; nunca se pinta como «sin métodos».
   */
  loadPedidoMethods(): void {
    this.pedidoMethodsRequested = true;
    this.pedidoMethodsStatus.set('loading');
    this.posShipping
      .getShippingMethods()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (methods) => {
          this.pedidoShippingMethods.set(methods ?? []);
          this.pedidoMethodsStatus.set('ready');
        },
        error: () => {
          this.pedidoMethodsRequested = false;
          this.pedidoMethodsStatus.set('error');
        },
      });
  }

  /** Clic en un método de envío de la lista de «Pedido». */
  onPedidoMethodPicked(methodId: number): void {
    this.pickedMethodId.set(methodId);
  }

  /** «Vender con alias» desde el buscador de «Pedido». */
  onPedidoUseAlias(): void {
    this.onSelectSaleMode('alias');
  }

  /** «Cambiar cliente» en el estado [B] de «Pedido». */
  onPedidoChangeCustomer(): void {
    if (this.saleMode() === 'alias') {
      this.customerAlias.set('');
      this.onSelectSaleMode('customer');
    }
    this.customerPickerOpen.set(true);
  }

  /** «Configurar envíos» cuando la tienda no tiene métodos activos. */
  onConfigureShipping(): void {
    this.router.navigate(['/admin/settings/shipping']);
  }

  /** Aviso de Cobro · «Corregir dirección»: vuelve a «Pedido» con el formulario. */
  onNoticeFixAddress(): void {
    const ship = this.shippingStep();
    const addressId = ship?.addressId() ?? null;
    if (ship && addressId != null) ship.editSavedAddress(addressId);
    else ship?.addressEditing.set(true);
    this.deliveryDetailsOpen.set(true);
    this.goToStepKey('entrega');
    this.focusActiveStepSoon();
  }

  /** Aviso de Cobro · «Reintentar»: vuelve a cotizar tras un fallo del servidor. */
  onNoticeRetry(): void {
    this.shippingStep()?.retryQuote();
  }

  /** Aviso de Cobro · «Poner precio a mano»: tarifa personalizada. */
  onNoticeManualPrice(): void {
    this.shippingStep()?.useCustomShippingRate();
  }

  onNoticeManualAmount(amount: number): void {
    this.shippingStep()?.onShippingCostChange(amount);
  }

  onNoticeManualReason(reason: string): void {
    this.shippingStep()?.manualShippingReason.set(reason);
  }

  /** Intento de cobro con el envío sin resolver: resalta el aviso 3 s. */
  private flashShippingNotice(): void {
    this.shippingNoticeFlash.set(true);
    if (this.shippingNoticeFlashTimer) clearTimeout(this.shippingNoticeFlashTimer);
    this.shippingNoticeFlashTimer = setTimeout(() => this.shippingNoticeFlash.set(false), 3000);
  }

  onEntregaChoiceChange(choice: EntregaChoice): void {
    // F-FLETE — el testigo `entregaTouched` NO se marca aquí: el template usa
    // el two-way `[(choice)]="entregaChoice"` y este handler no está en ese
    // camino. Lo marca el effect que observa `entregaChoice` contra
    // `seededEntrega`, que cubre ambas entradas.
    this.entregaChoice.set(choice);
  }

  /** Cliente elegido/creado: preserva la lógica de selectCustomer y avanza al siguiente paso. */
  onSelectCustomerAndAdvance(customer: PosCustomer): void {
    this.customerPickerOpen.set(false);
    this.selectCustomer(customer);
    if (this.unifiedDelivery() && this.currentStepKey() === 'entrega') {
      // pos-envio-flujo — la línea de sede pone la dirección y el envío se
      // cotiza solo: «Pedido» avanza en cuanto ambos llegan (asíncronos).
      this.deliveryDetailsOpen.set(false);
      this.showCustomerError.set(false);
      // El cliente llega al carrito de forma asíncrona: hasta entonces
      // «Pedido» no se da por respondido sin él (ni con el anterior, H3).
      this.deliveryIdentityPending.set(true);
      this.pendingDeliveryCustomerId.set(customer.id ?? null);
      this.deliveryAddressFocusPending.set(true);
      this.tapAdvancePending.set('entrega');
      this.onSectionInteraction('entrega', { flashMissing: false });
      return;
    }
    if (this.returnToPedidoForDelivery(customer.id ?? null)) return;
    if (!this.addressInCliente()) {
      // El cliente recién elegido llega al carrito después: este avance lo da
      // por bueno (el pedido programado ya no exige un «Continuar» extra).
      this.customerResolvedPending = true;
      try {
        this.autoAdvanceTo(this.currentStep() + 1);
      } finally {
        this.customerResolvedPending = false;
      }
      return;
    }
    // R3 — domicilio: avanza en cuanto el método, la dirección guardada del
    // cliente y el costo quedan listos (llegan de forma asíncrona).
    this.tapAdvancePending.set('cliente');
    this.onSectionInteraction('cliente', { flashMissing: false });
  }

  // ── Cliente step handlers ───────────────────────────────────────────────
  toggleAnonymousSale(enabled: boolean): void {
    this.userOverrideAnonymous.set(enabled);
    this.saleMode.set(enabled ? 'anonymous' : 'customer');
  }

  /** Cliente elegido/creado en el selector inline. */
  selectCustomer(customer: PosCustomer): void {
    this.closeCustomerQuickEdit();
    this.clientePicked.set(true);
    this.userOverrideAnonymous.set(false);
    this.saleMode.set('customer');
    // QUI-737 (B.4) — un cliente real gana: cualquier alias previo se limpia.
    this.customerAlias.set('');
    // A customer is now attached → clear any flashed "falta cliente" hint.
    this.showCustomerError.set(false);
    // El padre (POS) es dueño del carrito; solo re-emitimos.
    this.customerSelected.emit(customer);
  }

  /**
   * «Volver» del buscador abierto para cambiar el cliente: lo cierra y deja
   * el cliente que ya estaba. En «Cliente» la sección vuelve a contraerse.
   * Sin cliente no hay nada que conservar: el buscador sigue a la vista.
   */
  onCustomerSearchDismissed(): void {
    if (!this.cartState()?.customer) return;
    this.customerPickerOpen.set(false);
    if (this.currentStepKey() === 'cliente') {
      this.onSectionInteraction('cliente', { flashMissing: false });
    }
  }

  /** "Quitar cliente / venta anónima" desde el selector inline. */
  onCustomerCleared(): void {
    this.closeCustomerQuickEdit();
    this.customerPickerOpen.set(false);
    this.toggleAnonymousSale(true);
    this.customerCleared.emit();
  }

  /**
   * QUI-737 (B.4) — write del input de alias al signal. Zoneless-safe: `set()`
   * notifica a `customerAlias` y el template se re-renderiza al vuelo.
   */
  onAliasInput(event: Event): void {
    this.customerAlias.set((event.target as HTMLInputElement).value);
  }

  // ── Step passthrough outputs ─────────────────────────────────────────────
  onCheckoutCompleted(paymentData: any): void {
    this.withholdingCertificate.finishSale(
      paymentData?.order?.id,
      this.saleWithholding() > 0,
    );
    this.checkoutCompleted.emit(paymentData);
    // Successful finalization → leave the shell pristine for the next open.
    this.resetState();
  }

  onRequestCustomer(): void {
    this.requestCustomer.emit();
  }

  onTableSessionOpened(result: OpenTableSessionResult): void {
    this.tableSessionOpened.emit(result);
  }

  // ── Guardar borrador (folded from the retired pos-order-create-modal) ────
  /**
   * Restaurant + prepared lines that still need to be fired to the kitchen.
   * Copied verbatim from the legacy `pos-order-create-modal`; skipKds lines
   * ("usar stock") are excluded so they don't open the counter-fire /
   * table-append paths for the wrong reason.
   */
  readonly hasUnfiredPreparedItems = computed(() => {
    if (!this.integration.isRestaurantMode()) return false;
    return (this.cartState()?.items ?? []).some(
      (it: CartItem) =>
        it.itemType !== 'custom' &&
        (it.product as any)?.product_type === 'prepared' &&
        it.skipKds !== true,
    );
  });

  /**
   * Footer "Guardar borrador" dispatcher. Replicates the legacy modal's
   * `onConfirm()`: three branches by restaurant mode / open table session /
   * unfired prepared items. The `canConfirm()` gate is replaced by a plain
   * non-empty cart check (the modal's fulfillment/consumo gate lived inside
   * the Cobro step here).
   */
  onSaveDraft(): void {
    // QUI-1255 — nunca guarda con «Editar datos del cliente» a medias.
    if (this.submittingDraft() || this.customerQuickEditOpen()) return;

    const state = this.cartState();
    if (!state || !(state.items?.length ?? 0)) return;

    // QUI-1341 — un borrador no confirma la venta que cancela la anterior.
    if (this.saleReplacement.blocksUnconfirmed(state)) return;

    // A station schedule whose deposit quote was never read: read it again, then save (or say why not).
    if (state.linkedOrderId == null && linesMissingStationCharge(state).length > 0) {
      this.cartService
        .refreshMissingStationCharges()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (stillMissing) => (stillMissing > 0 ? this.toastService.error(STATION_QUOTE_RETRY_MESSAGE) : this.onSaveDraft()),
          error: () => this.toastService.error(STATION_QUOTE_RETRY_MESSAGE),
        });
      return;
    }
    const depositBlocker = consumableDepositOffCounterBlocker(state, (n) => this.currencyService.format(n));
    if (depositBlocker) {
      this.toastService.error(depositBlocker);
      return;
    }

    // A delivery draft must not silently become a counter/direct-delivery
    // order when the shipping step has no selected method. Navigate back to
    // the step if the cashier pressed Guardar from elsewhere in the wizard.
    const deliveryShipping = this.effectiveIntent() === 'delivery'
      ? this.shippingStep()?.buildShippingContext() ?? null
      : null;
    if (this.effectiveIntent() === 'delivery' && !deliveryShipping) {
      this.toastService.warning('Selecciona un método de envío antes de guardar esta entrega a domicilio.');
      this.goToStepKey(this.shippingSectionKey());
      return;
    }

    this.submittingDraft.set(true);

    // Envío: el borrador es un pedido a domicilio, no una cuenta de mesa ni
    // una orden de mostrador. Las ramas de restaurante de abajo lo mandarían a
    // la mesa abierta (o abrirían una) y descartarían método, costo, dirección
    // y notas del envío. Se guarda como borrador con su contexto de envío; la
    // cocina se dispara al cobrarlo, igual que en la venta directa.
    if (this.effectiveIntent() === 'delivery') {
      this.createRetailDraft(state, deliveryShipping);
      return;
    }

    const isRestaurant = this.integration.isRestaurantMode();
    const session = this.integration.currentTableSession();
    // Con «Cambiar mesa» la elegida puede no ser la de la cuenta abierta: se
    // guarda en la que ve el cajero.
    const pickedTableId = this.checkoutTableId();
    const sameTable = pickedTableId == null || session?.table_id === pickedTableId;

    if (isRestaurant && session?.order_id && sameTable) {
      // B12 — la sesión cacheada puede sobrevivir a la venta anterior
      // (cobrar/"Nueva venta" no siempre la limpian) y apuntar a una orden
      // que YA NO está en draft. Reusarla a ciegas revienta
      // `addItemsToTableSession` con TABLE_SESSION_ORDER_NOT_DRAFT. Se
      // refresca contra el servidor antes de reusarla; si ya no sirve, se
      // descarta y el flujo sigue como si no hubiera sesión abierta.
      this.integration
        .refreshTableSession(session.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (freshSession) => {
            const stillDraftable =
              !!freshSession &&
              !freshSession.closed_at &&
              freshSession.order?.state === 'draft';
            if (stillDraftable) {
              this.appendToTableAndFire(state, freshSession);
            } else {
              this.integration.clearTableSession();
              this.continueSaveDraftWithoutTableSession(state);
            }
          },
          error: () => {
            // Sesión ilegible en servidor (borrada/expirada): mismo
            // tratamiento que "ya no sirve" — nunca bloquear Guardar por esto.
            this.integration.clearTableSession();
            this.continueSaveDraftWithoutTableSession(state);
          },
        });
      return;
    }

    this.continueSaveDraftWithoutTableSession(state);
  }

  /**
   * Resto de `onSaveDraft` cuando no hay (o ya no sirve) una sesión de mesa
   * cacheada. Extraído para que B12 pueda re-entrar aquí tras descartar una
   * sesión obsoleta sin duplicar las ramas mesa-elegida / mostrador-con-fire
   * / retail.
   */
  private continueSaveDraftWithoutTableSession(state: CartState): void {
    const isRestaurant = this.integration.isRestaurantMode();
    const hasPrepared = this.hasUnfiredPreparedItems();

    // QUI-535: el picker ya no abre la mesa al elegirla, así que un borrador
    // sobre una mesa elegida debe abrir su cuenta AQUÍ. Guardar el borrador de
    // una mesa ES abrir su cuenta: es una acción explícita del operador, no
    // navegación del wizard, y sin esto los platos quedarían en una orden de
    // mostrador desligada de la mesa.
    const pickedTableId = this.checkoutTableId();
    if (isRestaurant && pickedTableId != null) {
      this.openPickedTableThenAppend(pickedTableId, state);
      return;
    }

    if (isRestaurant && hasPrepared && !this.integration.currentTableSession()) {
      this.createCounterAndFire(state);
      return;
    }

    this.createRetailDraft(state);
  }

  private createCounterAndFire(state: CartState): void {
    const hasProductLines = state.items.some((it) => it.itemType !== 'custom');
    if (!hasProductLines) {
      this.submittingDraft.set(false);
      this.toastService.warning('Agrega productos al carrito antes de crear la orden');
      return;
    }
    // P0-3 — el borrador de mostrador va por el mismo carril que «Guardar
    // borrador» (`/store/payments/pos` con `is_draft`), que resuelve en
    // servidor el impuesto de catálogo por línea. Se aplica la misma política
    // de cliente que `createRetailDraft`: el backend exige cliente
    // (`POS_CUSTOMER_REQUIRED_001`) salvo venta anónima o alias permitidos.
    if (
      !this.isAnonymousSale() &&
      this.saleMode() !== 'alias' &&
      (!state.customer || state.customer.id == null)
    ) {
      this.submittingDraft.set(false);
      this.toastService.error(
        'Selecciona o crea un cliente antes de guardar la orden.',
      );
      return;
    }
    const customerPicked = state.customer?.id != null;
    const draftState =
      (this.isAnonymousSale() || this.saleMode() === 'alias') && !customerPicked
        ? { ...state, customer: null }
        : state;
    this.integration
      .createCounterDraftOrder(draftState, this.customerAliasForPayload())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order) => {
          const orderId = order?.id;
          const preparedIds = this.preparedItemIdsFromOrder(order);
          this.maybeFireAndFinish(
            orderId, preparedIds, state, order, this.integration.fireCounterOrder(order, preparedIds),
          );
        },
        error: (err) => {
          this.submittingDraft.set(false);
          this.toastService.error(this.toastError(err, 'No se pudo crear la orden'));
        },
      });
  }

  /**
   * Abre la cuenta de la mesa elegida en el picker y encadena el borrador sobre
   * su orden draft. Solo se llama desde "Guardar borrador" — el cobro NO pasa por
   * aquí (el backend abre y cierra la sesión dentro de su transacción).
   */
  private openPickedTableThenAppend(tableId: number, state: CartState): void {
    const customerId = this.resolveCustomerId(state.customer);
    this.integration
      .openTableSession({
        table_id: tableId,
        // QUI-737 (B.4) — alias aplica también a mesas (FB-21). Mutuamente
        // excluyente con customer_id; nunca '' (el DTO colapsa a undefined).
        ...(customerId > 0 ? { customer_id: customerId } : {}),
        ...(this.saleMode() === 'alias'
          ? { customer_alias: this.customerAlias() || undefined }
          : {}),
        ...this.sellerCode.payload(),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          const session: any = (result as any)?.session ?? result;
          if (!session?.id || !session?.order_id) {
            this.submittingDraft.set(false);
            this.toastService.error('No se pudo abrir la mesa');
            return;
          }
          // Mantiene al POS al día con la sesión recién abierta.
          this.onTableSessionOpened(result);
          // El picker del checkout solo selecciona la mesa: la apertura real
          // ocurre aquí al guardar el borrador, no en el modal de selección.
          if (result.previous_table_status === 'cleaning') {
            this.toastService.warning(
              ERROR_MESSAGES['TABLE_REOPENED_FROM_CLEANING_001'],
              undefined,
              5000,
            );
          }
          this.appendToTableAndFire(state, session);
        },
        error: (err) => {
          this.submittingDraft.set(false);
          this.toastService.error(this.toastError(err, 'No se pudo abrir la mesa'));
        },
      });
  }

  private appendToTableAndFire(state: CartState, session: any): void {
    // La cuenta de la mesa guarda unidades sueltas: la caja se cobraría como una.
    if (state.items.some(isPresentationLine)) {
      this.submittingDraft.set(false);
      this.toastService.warning(PRESENTATION_ON_TABLE_MESSAGE);
      return;
    }
    const items = state.items
      .filter((it) => it.itemType !== 'custom')
      .map((it) => ({
        product_id: Number((it.product as any).id),
        quantity: it.quantity,
        product_variant_id: it.variant_id ?? undefined,
        // QUI-653 — la decisión "para llevar" viaja desde la línea del carrito
        // hasta `order_items.is_takeaway`. Se propaga aquí y en
        // `pos.component.ts`: son los DOS caminos por los que el POS empuja
        // items a una mesa, y si solo uno lo llevara la marca dependería de qué
        // botón usó el cajero.
        // Orden 'Para llevar' (paso Consumo en 'entrega'): estampa TODAS las
        // líneas aunque el carrito no traiga la marca per-línea.
        ...((it.isTakeaway || this.isTakeawayOrder()) && {
          is_takeaway: true,
        }),
        // Nota del mesero por línea capturada en el carrito
        ...(it.notes?.trim() && { notes: it.notes.trim() }),
        // QUI-1277 — adiciones: el servidor valida reglas y precio.
        ...tableLineOptionIds(it),
        ...(it.option_notes?.length && { option_notes: it.option_notes }),
      }));
    if (items.length === 0) {
      this.submittingDraft.set(false);
      this.toastService.warning('Agrega productos al carrito antes de crear la orden');
      return;
    }
    this.integration
      .addItemsToTableSession(session.id, items)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          const orderId = updated?.order?.id ?? session.order_id;
          // Solo los ítems recién agregados: la orden draft de la mesa puede
          // arrastrar líneas ya disparadas de una ronda anterior.
          const justAdded = this.justAddedItemIds(
            updated?.order?.order_items ?? [],
            items,
          );
          // …y de esos, los de la comanda en papel y los `prepared` que el
          // cajero no marcó "usar stock". Mandar un retail al KDS le pondría
          // `inventory_consumed_at_fire=true` y el pago dejaría de descontar
          // su stock (ver skill vendix-restaurant-ops).
          const orderItemIds = this.preparedItemIdsFromOrder(
            updated?.order,
          ).filter((id) => justAdded.has(id));
          this.maybeFireAndFinish(orderId, orderItemIds, state, updated?.order);
        },
        error: (err) => {
          this.submittingDraft.set(false);
          this.toastService.error(this.toastError(err, 'No se pudo agregar ítems a la mesa'));
        },
      });
  }

  private createRetailDraft(
    state: CartState,
    shipping: PosShippingSaleData | null = null,
  ): void {
    // Phase D.2 — draft path. We DO NOT open payment, we DO NOT navigate to
    // detail, and we emit ONLY `draftSaved` to the parent (never
    // `checkoutCompleted`). The parent already routes on `(draftSaved)` via
    // `onCreateOrderConfirmed`, which surfaces the order-confirmation modal
    // and clears the cart; the cashier can decide to "Cobrar" next or close.
    //
    // The customer-id gate is enforced here as a defensive UI guard: the
    // backend is authoritative and will return `POS_CUSTOMER_REQUIRED_001`,
    // but failing locally saves a round-trip and keeps the cashier oriented.
    // Anonymous sales skip the customer gate when the policy allows them:
    // `pos.allow_anonymous_sales=true` is the POS-side source for the
    // cashier; `settings.checkout.require_customer_data` is enforced by the
    // backend separately.
    if (
      !this.isAnonymousSale() &&
      this.saleMode() !== 'alias' &&
      (!state.customer || state.customer.id == null)
    ) {
      this.submittingDraft.set(false);
      this.toastService.error(
        'Selecciona o crea un cliente antes de guardar la orden.',
      );
      return;
    }

    // Anonymous draft: the shell flags the sale as anonymous but the parent's
    // cartState.customer may still hold a previously-picked customer. We clone
    // the cart with customer=null so the backend stores the draft without a
    // customer row (Consumidor Final), per the existing saveDraft contract.
    //
    // CP-POS-MODAL-SCOPE-001 / Phase F.2 — defensive guard against the
    // `anonymousSalesAsDefault=true` re-sync race: if the cart carries a
    // non-null customer row the cashier picked, the draft MUST save with that
    // customer attached, regardless of the anonymous toggle state. The toggle
    // is a defaulting convenience, not an override of an explicit pick.
    const customerPicked = state.customer?.id != null;
    const draftState =
      this.saleMode() === 'alias' || (this.isAnonymousSale() && !customerPicked)
        ? { ...state, customer: null }
        : state;

    if (shipping?.deliveryType === 'home_delivery' && this.saleMode() === 'alias') {
      const ship = this.shippingStep();
      if (!ship?.canConfirm()) {
        this.submittingDraft.set(false);
        ship?.flashValidation();
        this.goToStepKey(this.shippingSectionKey());
        return;
      }
      // El backend crea/enlaza la dirección huérfana en la transacción POS.
      this.submitRetailDraft(draftState, { ...shipping, shippingAddressId: undefined });
      return;
    }

    this.submitRetailDraft(draftState, shipping);
  }

  private submitRetailDraft(state: CartState, shipping: PosShippingSaleData | null): void {
    this.paymentService
      .saveDraft(
        state,
        'current_user',
        this.customerAliasForPayload(),
        shipping,
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          this.submittingDraft.set(false);
          if (!res?.success) {
            this.toastService.error(res?.message || 'Error al crear la orden');
            return;
          }
          this.toastService.success(res.message || 'Orden creada correctamente');
          this.finishDraft(res.order ?? null, [], false);
        },
        error: (err: any) => {
          this.submittingDraft.set(false);
          if (shipping) this.shippingStep()?.requoteRejectedShipping(err);
          this.toastService.error(this.toastError(err, 'Error al crear la orden'));
        },
      });
  }

  private maybeFireAndFinish(
    orderId: number | undefined,
    orderItemIds: number[],
    state: CartState,
    fallbackOrder?: any,
    fire$?: ReturnType<PosRestaurantIntegrationService['maybeFireKitchen']>,
  ): void {
    if (!orderId) {
      this.finishDraft(null, orderItemIds, false);
      return;
    }
    (fire$ ?? this.integration.maybeFireKitchen(orderId, orderItemIds))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (fireRes) => {
          const fired = !!fireRes && fireRes.fired_item_ids.length > 0;
          if (fired) {
            this.toastService.success('Orden creada y enviada a cocina');
            this.kitchenTicketPrint.printAfterFire(
              fireRes?.kitchen_ticket_ids ??
                (fireRes ? [fireRes.kitchen_ticket_id] : []),
              undefined,
              orderId,
            );
          } else {
            this.toastService.success('Orden creada');
          }
          if (fireRes?.stock_warnings?.length) {
            this.toastService.warning(
              formatStockWarningSummary(fireRes.stock_warnings),
            );
          }
          this.finishPersistedDraft(orderId, orderItemIds, fired, fallbackOrder);
        },
        error: (err) => {
          // Order already persisted — surface the error but do not roll back.
          this.toastService.warning(
            'La orden se creó pero no se pudo enviar a cocina. Reintenta desde el panel.',
          );
          console.error('maybeFireKitchen failed', err);
          this.finishPersistedDraft(orderId, orderItemIds, false, fallbackOrder);
        },
      });
    void state; // keep for future extensions (notes / customer)
  }

  private finishPersistedDraft(
    orderId: number,
    orderItemIds: number[],
    firedToKitchen: boolean,
    fallbackOrder?: any,
  ): void {
    // El resultado de fire contiene solo ids. La confirmación/tiquete debe
    // mostrar el número, alias y totales PERSISTIDOS, no un {id} parcial que
    // pinta Borrador #N/A y $0 tras guardar correctamente la mesa.
    this.ordersService.getOrderById(String(orderId))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order) => this.finishDraft(order, orderItemIds, firedToKitchen),
        error: () => {
          this.toastService.warning(
            'La orden se guardó, pero no se pudo cargar su resumen. Revisa el detalle antes de cobrar.',
          );
          this.finishDraft(
            { ...fallbackOrder, id: orderId, order_number: fallbackOrder?.order_number || String(orderId) },
            orderItemIds,
            firedToKitchen,
          );
        },
      });
  }

  private finishDraft(
    order: any,
    orderItemIds: number[],
    firedToKitchen: boolean,
  ): void {
    const choice = this.entregaChoice();
    const fulfillment: FulfillmentType | null =
      choice === 'mesa' ? 'consumo' : choice === 'llevar' ? 'entrega' : null;
    // La sesión realmente abierta es la verdad de dónde quedó el borrador; si no
    // hay ninguna, la mesa que eligió el operador.
    const tableId =
      this.integration.currentTableSession()?.table_id ??
      this.entregaStep()?.effectiveTableId() ??
      this.tableId() ??
      null;

    this.draftSaved.emit({ order, fulfillment, tableId, firedToKitchen });

    this.cartService
      .clearCart()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.isOpenChange.emit(false),
        error: () => this.isOpenChange.emit(false),
      });

    this.submittingDraft.set(false);
    void orderItemIds;
  }

  // ─── Draft helpers (copied from the legacy modal) ────────────────────────
  /**
   * Ids de las líneas que creó este envío. El servidor crea una línea nueva
   * por cada una enviada (nunca suma a una existente), así que cada línea
   * enviada reclama la más reciente que coincide: una ronda anterior con el
   * mismo plato y cantidad no vuelve a salir a cocina.
   */
  private justAddedItemIds(
    orderItems: any[],
    sent: { product_id: number; product_variant_id?: number; quantity: number }[],
  ): Set<number> {
    const pending = [...sent];
    const ids = new Set<number>();
    const newestFirst = [...orderItems].sort((a, b) => Number(b.id) - Number(a.id));
    for (const line of newestFirst) {
      if (line.inventory_consumed_at_fire === true || line.cancelled_at) continue;
      const index = pending.findIndex(
        (item) =>
          item.product_id === Number(line.product_id) &&
          Number(item.product_variant_id ?? 0) === Number(line.product_variant_id ?? 0) &&
          Number(item.quantity) === Number(line.quantity),
      );
      if (index < 0) continue;
      pending.splice(index, 1);
      ids.add(Number(line.id));
    }
    return ids;
  }

  /** Lo que se envía a cocina: platos y, en física e híbrida, lo que solo va en la comanda (QUI-1507). */
  private preparedItemIdsFromOrder(order: any): number[] {
    const onPaper = new Set<number>(order?.kitchen_paper_pending_item_ids ?? []);
    const items: any[] = order?.order_items ?? [];
    const cart = this.cartState()?.items ?? [];
    const skipKdsKeys = new Set<string>();
    for (const ci of cart) {
      if (ci?.skipKds !== true) continue;
      const pid = Number((ci.product as any)?.id);
      if (!Number.isFinite(pid)) continue;
      const vid = ci.variant_id ?? null;
      skipKdsKeys.add(`${pid}::${vid}`);
    }
    return items
      .filter(
        (it) =>
          it?.product?.product_type === 'prepared' ||
          it?.product_type === 'prepared' ||
          // La cuenta de mesa solo trae `item_type` (tipo al crear la línea).
          it?.item_type === 'prepared' ||
          onPaper.has(Number(it?.id)),
      )
      .map((it) => {
        const pid = Number(it?.product_id);
        const vid = it?.product_variant_id ?? null;
        return {
          id: Number(it.id),
          skip: skipKdsKeys.has(`${pid}::${vid}`),
        };
      })
      .filter((x) => Number.isFinite(x.id) && !x.skip)
      .map((x) => x.id);
  }

  private resolveCustomerId(customer: PosCustomer | null | undefined): number {
    if (!customer) return 0;
    const id = Number((customer as any).id);
    return Number.isFinite(id) && id > 0 ? id : 0;
  }

  /**
   * QUI-737 (B.4) — alias para el payload, solo en modo alias y nunca `''`.
   * `undefined` en cualquier otro modo (anónimo/cliente) para que el @Transform
   * del DTO no reciba un string vacío.
   */
  private customerAliasForPayload(): string | undefined {
    return this.saleMode() === 'alias'
      ? this.customerAlias().trim() || undefined
      : undefined;
  }

  // ── H3.6 Cargo a habitación ─────────────────────────────────────────────
  private readonly lodgingReservations = inject(LodgingReservationsService);
  readonly roomChargeOpen = signal(false);
  readonly roomChargeBusy = signal(false);
  /** Draft already saved by a failed attempt: a retry charges the same sale. */
  private roomChargeOrderId: number | null = null;
  private roomChargeOrder: any = null;

  /**
   * Hotel stores (Hotelería) with `store:lodging:folio:charge` can charge a
   * new POS sale to an in-house room instead of collecting money. Not for an
   * edit, a draft-only checkout or a sale already on a table account.
   */
  readonly canChargeToRoom = computed(
    () =>
      this.authFacade.isHospitality() &&
      this.authFacade.userPermissions().includes('store:lodging:folio:charge') &&
      this.effectiveMode() === 'create-payment' &&
      this.integration.currentTableSession() == null &&
      (this.cartState()?.items?.length ?? 0) > 0,
  );

  openRoomCharge(): void {
    if (!this.canChargeToRoom() || this.checkoutActionsLocked()) return;
    // QUI-1341 — cargar a la habitación guarda un borrador, no confirma la venta.
    if (this.saleReplacement.blocksUnconfirmed(this.cartState())) return;
    this.roomChargeOpen.set(true);
  }

  closeRoomCharge(): void {
    if (this.roomChargeBusy()) return;
    this.roomChargeOpen.set(false);
    if (this.roomChargeOrderId != null) {
      this.toastService.warning('La venta quedó guardada como borrador; puedes cobrarla desde Borradores.');
      const order = this.roomChargeOrder;
      this.roomChargeOrderId = null;
      this.roomChargeOrder = null;
      // Mismo camino que el borrador normal: emite draftSaved, limpia el
      // carrito y cierra, para no cobrar dos veces ni repetir comandas.
      this.finishDraft(order, [], true);
    }
  }

  /**
   * Saves the sale as a draft with the existing POS endpoint (no payment, no
   * cash, no POS document), fires its prepared items like any counter draft
   * and moves it to the room folio. The folio invoice bills it at check-out.
   */
  onRoomChargeConfirmed(room: InHouseRoom): void {
    const state = this.cartState();
    if (!state?.items?.length || this.roomChargeBusy()) return;
    if (this.saleReplacement.blocksUnconfirmed(state)) return;
    this.roomChargeBusy.set(true);
    const draftState = state.customer?.id != null ? state : { ...state, customer: null };
    const orderId$ =
      this.roomChargeOrderId != null
        ? of(this.roomChargeOrderId)
        : this.integration.createCounterDraftOrder(draftState, this.customerAliasForPayload()).pipe(
            switchMap((order) => {
              this.roomChargeOrderId = order.id;
              this.roomChargeOrder = order;
              return this.integration
                .fireCounterOrder(order, this.preparedItemIdsFromOrder(order))
                .pipe(
                  // Con «Caja» apagada la imprime este equipo; si no, el servidor.
                  tap((fired) => {
                    if (!fired) return;
                    this.kitchenTicketPrint.printAfterFire(
                      fired.kitchen_ticket_ids ?? [fired.kitchen_ticket_id], undefined, order.id,
                    );
                  }),
                  catchError(() => of(null)),
                  map(() => order.id),
                );
            }),
          );
    orderId$
      .pipe(
        switchMap((order_id) =>
          this.lodgingReservations.chargeToRoom({
            reservation_room_id: room.reservation_room_id,
            order_id,
          }),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (result) => {
          this.roomChargeBusy.set(false);
          this.roomChargeOrderId = null;
          this.roomChargeOrder = null;
          this.roomChargeOpen.set(false);
          this.toastService.success(result.message);
          this.cartService
            .clearCart()
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: () => this.isOpenChange.emit(false),
              error: () => this.isOpenChange.emit(false),
            });
        },
        error: (err: unknown) => {
          this.roomChargeBusy.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : this.toastError(err, 'No se pudo cargar a la habitación'),
          );
        },
      });
  }

  private toastError(err: any, fallback: string): string {
    const msg = extractApiErrorMessage(err);
    return msg && msg.length ? msg : fallback;
  }

  // ── Close ────────────────────────────────────────────────────────────────
  onModalClosed(): void {
    this.quickSaleArmed.set(false);
    this.customerSelector()?.reset();
    this.isOpenChange.emit(false);
    this.closed.emit();
  }
}

/**
 * Stitch 11b (5) — visibilidad renderizada para el trap de Tab: excluye
 * `display:none` (sin rects, incluye ancestros ocultos) y
 * `visibility:hidden` (conserva rects pero no es focuseable por teclado).
 */
function isRenderedVisible(el: HTMLElement): boolean {
  if (el.getClientRects().length === 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== 'hidden' && style.display !== 'none';
}

/**
 * R7 — a key belongs to the checkout when it starts inside it, or on `body`
 * (focus lost after the open panel hid the focused control) while the
 * checkout is the top modal: a dialog stacked above it (POS customer modal)
 * owns its own keys even when its focus fell to `body`.
 */
function isOutsideShell(target: EventTarget | null, host: HTMLElement): boolean {
  if (!(target instanceof Node)) return false;
  if (target !== document.body) return !host.contains(target);
  const wrappers = document.querySelectorAll('[data-vendix-modal-wrapper]');
  const top = wrappers[wrappers.length - 1];
  return !!top && !host.contains(top);
}

/** One stacked section of the single checkout panel. */
export interface PanelSection {
  key: string;
  index: number;
  label: string;
  state: 'done' | 'open' | 'todo' | 'optional';
  summary: string;
}

/** Read-only row of the reservation section. */
export interface ReservationRow {
  item: CartItem;
  name: string;
  when: string;
  who: string;
  pax: number | null;
  modality: string;
}

/** Footer button model (primary and secondary). */
export interface PanelCta {
  kind: 'continue' | 'submit' | 'save-table' | 'expand-cobro' | 'save-reservation';
  label: string;
  disabled: boolean;
  hint: string | null;
}

/** «2026-12-08» → «mar 8 dic» without going through UTC (no off-by-one day). */
function formatDateOnly(date: string | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date ?? '');
  if (!m) return date ?? '';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.toLocaleDateString('es-CO', { weekday: 'short', day: 'numeric', month: 'short' }).replace(/\./g, '');
}
