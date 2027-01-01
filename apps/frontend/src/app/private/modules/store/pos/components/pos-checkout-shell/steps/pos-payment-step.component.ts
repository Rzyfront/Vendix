import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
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
import { Observable, Subscription, finalize, firstValueFrom, switchMap, tap } from 'rxjs';

import {
  SpinnerComponent,
  ButtonComponent,
  ModalComponent,
  PaymentCollectorComponent,
  IconComponent,
} from '../../../../../../../shared/components';
import type {
  PaymentSubmit,
  CreditTerms,
  PaymentMode,
} from '../../../../../../../shared/components';
import type { PaymentLeg } from '../../../../../../../shared/components/payment-collector/payment-collector.model';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import {
  PosPaymentService,
  PaymentMethod,
  PosSalePaymentResponse,
} from '../../../services/pos-payment.service';
import type { PosPaymentLeg } from '../../../services/pos-payment.service';
import { PaymentMethodType } from '../../../../../../../shared/models/payment-method.model';
import {
  applyPosWithholding,
  resolvePosChargeRoute,
  resolvePosWithholdingToCollect,
  type PosChargeRoute,
} from '../../../utils/pos-withholding-collect.util';
import { FulfillmentType } from '../../pos-fulfillment-selector.component';
import type { CheckoutIntent } from '../pos-checkout-shell.component';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { PosWalletService, WalletInfo } from '../../../services/pos-wallet.service';
import {
  WompiService,
  WompiSubMethod,
  WompiPaymentStatusUpdate,
} from '../../../../../../../shared/services/wompi.service';
import { CartState } from '../../../models/cart.model';
import { PosCartService } from '../../../services/pos-cart.service';
import { PosRestaurantIntegrationService } from '../../../services/pos-restaurant-integration.service';
import { extractApiError } from '../../../../../../../shared/utils/http-error.util';
import { finishInBackground } from '../../../../../../../core/utils/finish-in-background.util';
import { isTipPolicyActive } from '../../../../../../../core/utils/tip-policy.util';
import { isOnscreenKeypadEnabled } from '../../../../../../../core/utils/onscreen-keypad.util';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import type { BusinessHours } from '../../../../../../../core/models/store-settings.interface';
import { ERROR_MESSAGES } from '../../../../../../../core/utils/error-messages';
import { PosSerialSelectionModalComponent } from '../../pos-serial-selection-modal/pos-serial-selection-modal.component';
import { SerialNumbersService } from '../../../../serial-numbers/services/serial-numbers.service';
import { PosRegisterConfigModalComponent } from '../../pos-register-config-modal.component';
import { DepositPaymentModalComponent } from '../../../../reservations/components/service-stations/deposit-payment-modal/deposit-payment-modal.component';
import type { DepositPaymentInput } from '../../../../reservations/components/service-stations/service-stations.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import {
  STATION_DEPOSIT_CUSTOMER_MESSAGE,
  STATION_QUOTE_RETRY_MESSAGE,
  consumableDepositLines,
  consumableDepositOffCounterBlocker,
  rentalMinimumBlocker,
  rentalMinimumTotal,
  stationChargeLegend,
  salePaidNow,
  stationDepositSignature,
  stationDepositRejection,
  isStationQuoteMissingError,
  linesMissingStationCharge,
  stationDepositSkippedMessage,
  withStationDeposits,
} from '../../../utils/pos-station-deposit.util';
import { PosSaleReplacementService } from '../../../services/pos-sale-replacement.service';
import { PosSaleReplacementNoticeComponent } from '../../pos-sale-replacement-notice.component';
import { PosSellerCodeService } from '../../../services/pos-seller-code.service';
import { SaleTicketAutoPrintService } from '../../../services/sale-ticket-auto-print.service';
import { PosSellerCodeFieldComponent } from '../../pos-seller-code-field/pos-seller-code-field.component';
import { PosCashRegisterService } from '../../../services/pos-cash-register.service';
import { CartItem } from '../../../models/cart.model';
import { resolveStockUnitsConsumed } from '../../../utils/line-units.util';
import { grossBeforeDiscount, unsavedOrderTipBase } from '../../../utils/pos-discount-tax.util';
import {
  COD_FREE_CREDIT_NOTICE,
  shouldSwitchCodToFreeCredit,
} from '../../../utils/cod-free-credit.util';
import { MultiSelectorOption } from '../../../../../../../shared/components/multi-selector/multi-selector.component';
import { SavedSaleTotals, savedSaleTotals } from '../../../utils/saved-sale-totals.util';
import { randomUuid } from '../../../../../../../shared/utils/random-uuid.util';
import { panelClock } from '../../../../../../../shared/utils/panel-reading.util';
import { PosLoyaltyComponent } from '../../pos-loyalty/pos-loyalty.component';

/**
 * Cobro multimétodo de contado: traduce los tramos del collector al DTO del
 * backend (`PaymentLegDto`). Claves snake_case EXACTAS; `leg.method` es eco
 * de UI y NUNCA viaja.
 */
function toPosPaymentLegs(legs: PaymentLeg[]): PosPaymentLeg[] {
  return legs.map((leg) => ({
    store_payment_method_id: leg.storePaymentMethodId,
    amount: leg.amount,
    ...(leg.amountReceived != null
      ? { amount_received: leg.amountReceived }
      : {}),
    ...(leg.reference ? { payment_reference: leg.reference } : {}),
    ...(leg.bankAccountId != null
      ? { bank_account_id: leg.bankAccountId }
      : {}),
  }));
}

/**
 * Copy en español para los rechazos multimétodo. `parseApiError` no tiene
 * estos códigos en `ERROR_MESSAGES` (catálogo fuera del alcance de este
 * paso), así que el consumidor los traduce aquí leyendo el `errorCode` que
 * el servicio deja en superficie.
 */
const MULTI_TENDER_ERROR_COPY: Record<string, string> = {
  PAY_MULTI_TENDER_SUM_MISMATCH:
    'La suma de los métodos no coincide con el total a cobrar. Revisa los montos e inténtalo de nuevo.',
  PAY_MULTI_TENDER_METHOD_NOT_ALLOWED:
    'Uno de los métodos no permite cobro combinado. Wallet requiere cliente y saldo; Wompi no se combina.',
  PAY_MULTI_TENDER_MULTIPLE_CASH:
    'Solo se permite un pago en efectivo dentro del cobro combinado.',
  PAY_MULTI_TENDER_CASH_INSUFFICIENT:
    'El efectivo recibido es menor que el monto en efectivo. Revisa el recibido.',
  // Abono (is_partial_payment) rejections.
  POS_PARTIAL_NOT_ALLOWED_001:
    'Este cobro no admite abono. Cobra el total, o guarda la orden y cobra después.',
  POS_PARTIAL_AMOUNT_001:
    'El abono debe ser mayor que cero y menor que el total de la orden.',
};

/** State of the primary action, published to the shell footer (`ctaChange`). */
export interface PosPaymentCta {
  label: string;
  disabled: boolean;
  hint: string | null;
  kind: 'pay' | 'partial' | 'credit' | 'reserve' | 'reserve-deposit';
}

/** Reservation cart context: labels switch to «Reservar y cobrar». */
export interface PosReservationContext {
  hasBooking: boolean;
}

/**
 * Fase 5·B1 — `app-pos-payment-step`.
 *
 * Step-child HEADLESS que hospeda el {@link PaymentCollectorComponent} y toda
 * la ORQUESTACIÓN de cobro que antes vivía en `PosPaymentInterfaceComponent`,
 * SIN su `<app-modal>` ni las secciones Resumen / Cliente (esas viven en el
 * shell). El comportamiento se preserva 1:1: gates de `onCollectorSubmit`
 * (cliente, caja, horario), construcción de `payment_request`,
 * `processSaleWithPayment`, manejo asíncrono de Wompi (nextAction + polling),
 * y venta a crédito (fiado libre vs financiado). El tipo de servicio
 * (fulfillment) y la mesa ahora los posee el paso Consumo y llegan por input
 * (`fulfillment`, `sessionId`, `tableId`).
 *
 * El shell lee las señales públicas (`canSubmit`, `mode`, `isWompiSelected`,
 * `selectedMethodType`, `isProcessing`) para el footer y dispara el cobro vía
 * `triggerSubmit()`.
 */
/**
 * An edited or adopted order is never charged as an abono, reservation
 * included: the backend partial plan does not cover adopted orders.
 */
export function isAdoptedOrEditedOrder(
  editingOrderId: unknown,
  linkedOrderId: unknown,
): boolean {
  return editingOrderId != null || linkedOrderId != null;
}

@Component({
  selector: 'app-pos-payment-step',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    SpinnerComponent,
    ButtonComponent,
    ModalComponent,
    PaymentCollectorComponent,
    PosSerialSelectionModalComponent,
    PosRegisterConfigModalComponent,
    DepositPaymentModalComponent,
    PosSellerCodeFieldComponent,
    PosSaleReplacementNoticeComponent,
    PosLoyaltyComponent,
  ],
  templateUrl: './pos-payment-step.component.html',
  styleUrl: './pos-payment-step.component.scss',
})
export class PosPaymentStepComponent implements OnInit {
  private readonly destroyRef = inject(DestroyRef);

  // ── Inputs (from shell) ──────────────────────────────────────────────────
  readonly cartState = input<CartState | null>(null);
  /**
   * Intención del checkout. Gatea `cash_on_delivery` (processing_mode
   * ON_DELIVERY): solo se ofrece en `delivery`; en entrega directa (mostrador) y
   * consumo en mesa se oculta aunque la tienda lo tenga activado.
   */
  readonly checkoutIntent = input<CheckoutIntent>('pickup');
  /** Restaurant stores that have at least one `prepared` line in the cart. */
  readonly isRestaurantWithPrepared = input<boolean>(false);
  /**
   * Mesa que este cobro debe materializar (QUI-535). La resuelve el shell con la
   * precedencia única "elección del operador primero"; viaja al backend como
   * `table_id` cuando NO hay {@link sessionId}, y el backend abre (o reusa), cobra
   * y cierra la sesión de esa mesa dentro de la transacción del pago.
   */
  readonly tableId = input<number | null>(null);
  /**
   * Fulfillment type — now OWNED by the Consumo step and passed in by the shell.
   * Forwarded onto the payment payloads (`paymentCompleted.emit(... fulfillment)`).
   */
  readonly fulfillment = input<FulfillmentType>('entrega');
  /**
   * QUI-653 — decisión "Para llevar" de la orden, computada por el shell
   * (`isTakeawayOrder`: paso Consumo visible + restaurante + fulfillment en
   * 'entrega'). Se reenvía a `processSaleWithPayment` para estampar
   * `is_takeaway` por línea. Default false = comportamiento actual.
   */
  readonly takeawayOrder = input<boolean>(false);
  /**
   * Tipo de entrega resuelto por el shell ('dine_in', 'direct_delivery', 'home_delivery').
   */
  readonly deliveryType = input<string | null>(null);
  /**
   * CP-POS-MODAL-SCOPE-001 / Phase F.11 — when the shell is paying an
   * EXISTING draft order (edit → Actualizar → Cobrar path), the charge
   * must hit POST `/store/orders/:id/flow/pay` (ordersService.flowPayOrder),
   * NOT the create-payment endpoint (processSaleWithPayment). The latter
   * would create a SECOND order instead of charging the one the cashier
   * is editing. Defaults to null so non-edit flows (create-draft and
   * create-payment fresh) keep their existing behavior.
   */
  readonly editingOrderId = input<number | null>(null);
  /**
   * Sesión de mesa PREEXISTENTE (módulo de mesas o QR del comensal) resuelta por
   * el shell. Cuando viene, se cobra contra ESA cuenta y {@link tableId} no se
   * envía — nunca se crea una segunda cuenta para la misma mesa.
   */
  readonly sessionId = input<number | null>(null);
  /** QUI-1284 — orden guardada que se cobra, para mostrar su vendedor (null = venta nueva). */
  readonly sellerOrderId = input<number | null>(null);
  /** QUI-1224 — forma de pago elegida en el encabezado de la orden; `null` = la de siempre. */
  readonly preferredMethodId = input<string | null>(null);
  /** QUI-1284 — pedir el código si esa orden no tiene vendedor (mesa abierta por el comensal). */
  readonly askSellerWithoutOwner = input<boolean>(false);
  /** Anonymous-sale flag owned by the shell (drives collector requireCustomer). */
  readonly isAnonymous = input<boolean>(false);
  /**
   * QUI-737 (B.4) — modo alias del shell. Junto con {@link isAnonymous} define el
   * "sin cliente formal": el collector NO exige cliente cuando es anónimo O alias.
   * Se pasa aparte porque el alias NO es anónimo (la venta se identifica por su
   * alias, no como Consumidor Final).
   */
  readonly isAlias = input<boolean>(false);
  /** QUI-737 (B.4) — texto del alias de la venta (ej. "Mesa 5"), desde el shell. */
  readonly customerAlias = input<string>('');
  /**
   * Payment methods supplied by the shell/parent. When null/empty the step
   * self-loads them (behavior-preserving fallback, mirrors the legacy
   * interface `loadPaymentMethods()`).
   */
  readonly paymentMethodsInput = input<PaymentMethod[] | null>(null, {
    alias: 'paymentMethods',
  });
  /** External processing flag OR-combined with the step's internal state. */
  readonly externalProcessing = input<boolean>(false, { alias: 'isProcessing' });
  /**
   * When false, the step does NOT execute the sale on collector submit; it only
   * runs the collector gate and emits {@link paymentReady} with the raw
   * {@link PaymentSubmit}. Used by the delivery flow, where the shell/shipping
   * step combines this payload into a single `processShippingSale` call. Pickup
   * keeps the default `true` (self-executes via `processSaleWithPayment`).
   */
  readonly autoExecute = input<boolean>(true);
  /**
   * Overrides the amount charged by the collector. Delivery passes
   * `cartTotal + shippingCost` here so the cash/change math reflects the real
   * charge; null → falls back to the cart total.
   */
  readonly amountOverride = input<number | null>(null);
  readonly paymentResetKey = input<number>(0);

  // ── Outputs (same contract the legacy interface emitted) ─────────────────
  readonly paymentCompleted = output<any>();
  readonly requestCustomer = output<void>();
  readonly walletLookup = output<{ id: number | string }>();
  /**
   * Deferred-execution channel (autoExecute=false): emits the collected payload
   * without processing it. The shell forwards it to the shipping step.
   */
  readonly paymentReady = output<PaymentSubmit>();
  /**
   * Bubbled from the collector's in-panel "Aceptar" (Monto sub-step). The shell
   * owns the advance/finalize timing (it waits for the green collapse animation).
   */
  readonly amountConfirmed = output<void>();
  /**
   * State of the primary action (label, disabled, hint, kind). The shell renders
   * its footer button from it and calls {@link requestSubmit} on click. Emits
   * only when the value changes.
   */
  readonly ctaChange = output<PosPaymentCta>();
  /**
   * Reservation cart: `{ hasBooking: true }` switches the labels to «Reservar y
   * cobrar $X» / «Reservar y cobrar anticipo $X» and skips the abono dialog (a
   * deposit below the total is expected). `null` = a normal sale.
   */
  readonly reservationContext = input<PosReservationContext | null>(null);

  /** The headless collector — the shell drives it through this step's API. */
  protected readonly collector = viewChild(PaymentCollectorComponent);

  private readonly sellerCodeField = viewChild(PosSellerCodeFieldComponent);

  private readonly sellerCode = inject(PosSellerCodeService);
  /** QUI-1341 — venta a crédito que reemplaza este cobro. */
  protected readonly saleReplacement = inject(PosSaleReplacementService);
  protected readonly replacesCreditSale = computed(
    () =>
      !this.isAnonymous() && !this.isAlias() && this.saleReplacement.matches(this.cartState()),
  );
  protected readonly loyaltyAllowed = computed(
    () =>
      this.editingOrderId() == null &&
      this.sessionId() == null &&
      this.reservationContext() == null &&
      this.cartState()?.linkedOrderId == null,
  );
  private readonly paymentService = inject(PosPaymentService);
  private readonly serialNumbersService = inject(SerialNumbersService);
  private readonly cashRegisterService = inject(PosCashRegisterService);
  readonly serialModalOpen = signal(false);
  readonly serialModalProductName = signal('');
  readonly serialModalQuantity = signal(1);
  readonly serialModalOptions = signal<MultiSelectorOption[]>([]);
  readonly serialModalLoading = signal(false);
  private serialQueue: CartItem[] = [];
  private pendingSerialSubmit: PaymentSubmit | null = null;
  private walletMultiAttemptKey: string | null = null;
  private walletMultiAttemptSignature: string | null = null;
  private readonly serialChoices = new Map<string, { productId: string; variantId: number | null; quantity: number; serialIds: number[]; serialNumbers: string[] }>();

  private serialQuantity(item: CartItem): number {
    // Mismo número que `stock_units_consumed` del cobro y que el commit de
    // inventario del backend (`stock_units_consumed ?? quantity`). La unidad
    // de venta ya trae `quantity` en unidad mínima: no se multiplica.
    return resolveStockUnitsConsumed(item) ?? item.quantity;
  }

  private needsImmediateSerialCapture(submit: Pick<PaymentSubmit, 'mode'>): boolean {
    return this.autoExecute() && this.checkoutIntent() === 'pickup' &&
      this.fulfillment() === 'entrega' && this.tableId() == null &&
      this.sessionId() == null && submit.mode === 'contado';
  }

  /**
   * QUI-576 — ÚNICO punto que decide a qué endpoint va el cobro. Lo usan el
   * submit (`onCollectorSubmit`, para elegir la llamada) y el preview
   * (`withholdingToCollect`, para mostrar neto o bruto), así nunca divergen.
   * `legs` son los tramos que viajan como `payments[]` (2+); con 1 tramo el
   * collector envía un escalar.
   */
  private resolveChargeRoute(args: {
    mode: PaymentSubmit['mode'] | null | undefined;
    multiLegs: ReadonlyArray<{ methodType: string }> | null;
    tip: number;
    methodType: string | null | undefined;
  }): {
    route: PosChargeRoute;
    immediateSerials: boolean;
    walletMultiInExistingOrder: boolean;
  } {
    const editingId = this.editingOrderId();
    const cart = this.cartState();
    const immediateSerials =
      !!args.mode &&
      this.needsImmediateSerialCapture({ mode: args.mode }) &&
      (cart?.items ?? []).some((item) => item.product.requires_serial_numbers);
    const walletMultiInExistingOrder = editingId != null &&
      !!args.multiLegs?.some((leg) => leg.methodType === PaymentMethodType.WALLET);
    const editingDigitalTip = editingId != null && !immediateSerials &&
      args.tip > 0 &&
      (args.methodType === PaymentMethodType.WOMPI ||
        args.methodType === PaymentMethodType.WALLET);
    const route = resolvePosChargeRoute({
      checkoutIntent: this.checkoutIntent(),
      editingOrderId: editingId,
      linkedOrderId: cart?.linkedOrderId ?? null,
      immediateSerials,
      walletMultiInExistingOrder,
      editingDigitalTip,
    });
    return { route, immediateSerials, walletMultiInExistingOrder };
  }

  // ── QUI-1193 · station deposit of a scheduled service ────────────────────
  private readonly currencyFormat = inject(CurrencyFormatService);
  /** Deposits already collected per cart line; kept (with their request_id) until the sale succeeds. */
  private readonly stationDeposits = new Map<string, DepositPaymentInput>();
  /** What each stored deposit was collected for, so a changed or removed line drops it. */
  private readonly stationDepositSignatures = new Map<string, string>();
  private pendingDepositSubmit: PaymentSubmit | null = null;
  private depositJustConfirmed = false;
  readonly depositModalOpen = signal(false);
  readonly depositModalAmount = signal(0);
  /** QUI-1283: same name the cart legend shows. */
  readonly depositModalTitle = signal('Anticipo de la estación');
  readonly depositModalSubtitle = signal<string | null>(null);
  private depositModalLineId: string | null = null;
  private depositModalMinimum = 0;

  readonly depositModalCustomer = computed(() => {
    const id = this.cartState()?.customer?.id;
    return id != null ? { id } : null;
  });

  private formatMoney = (amount: number): string => this.currencyFormat.format(amount);

  /**
   * Station deposit gate of a new schedule sold now. Returns true when the sale must not continue
   * yet: the payment would not settle the priced services' minimums (message), the free service's
   * deposit needs a customer (message) or its deposit is being collected (modal). The sale is only
   * submitted once every deposit is collected, so a reservation is never confirmed without it.
   */
  private gateStationDeposit(submit: PaymentSubmit): boolean {
    const cart = this.cartState();
    if (!cart || cart.linkedOrderId != null || this.editingOrderId() != null) return false;
    // Hotfix (anticipo obligatorio): a station schedule whose quote was never read (the read failed)
    // would skip the deposit. Read it again first; the sale is sent only once every quote is known.
    if (linesMissingStationCharge(cart).length > 0) {
      this.refreshStationQuotesThenResume(submit);
      return true;
    }
    const rentalMinimum = rentalMinimumTotal(cart);
    if (rentalMinimum > 0) {
      const blocker = rentalMinimumBlocker(rentalMinimum, salePaidNow(submit), this.formatMoney);
      if (blocker) {
        this.toastService.error(blocker);
        return true;
      }
    }
    this.pruneStationDeposits(cart);
    const pending = consumableDepositLines(cart).filter(({ item }) => !this.stationDeposits.has(item.id));
    if (pending.length === 0) return false;
    if (!cart.customer?.id) {
      this.toastService.info(STATION_DEPOSIT_CUSTOMER_MESSAGE);
      this.requestCustomer.emit();
      return true;
    }
    const { item, minimum } = pending[0];
    const booking = item.booking;
    this.pendingDepositSubmit = submit;
    this.depositModalLineId = item.id;
    this.depositModalMinimum = minimum;
    this.depositModalAmount.set(minimum);
    this.depositModalTitle.set(stationChargeLegend(item)?.title ?? 'Anticipo de la estación');
    this.depositModalSubtitle.set(
      [booking?.station_name, booking?.date ? `${booking.date} ${panelClock(String(booking.start_time ?? '').slice(0, 5))}`.trim() : null]
        .filter((part): part is string => !!part)
        .join(' · ') || null,
    );
    this.depositJustConfirmed = false;
    this.depositModalOpen.set(true);
    return true;
  }

  /** True while the missing station quotes are being read again (one read at a time). */
  private stationQuotesRefreshing = false;

  /**
   * Reads again the station quotes that are missing and resumes the sale; when a quote still cannot
   * be read the sale is not sent (the deposit rule of that station is unknown).
   */
  private refreshStationQuotesThenResume(submit: PaymentSubmit): void {
    if (this.stationQuotesRefreshing) {
      this.toastService.info('Consultando el anticipo de la estación…');
      return;
    }
    this.stationQuotesRefreshing = true;
    this.cartService
      .refreshMissingStationCharges()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stillMissing) => {
          this.stationQuotesRefreshing = false;
          if (stillMissing > 0) {
            this.toastService.error(STATION_QUOTE_RETRY_MESSAGE);
            return;
          }
          this.onCollectorSubmit(submit);
        },
        error: () => {
          this.stationQuotesRefreshing = false;
          this.toastService.error(STATION_QUOTE_RETRY_MESSAGE);
        },
      });
  }

  /**
   * Drops the stored deposit of every line that left the cart or whose station booking / minimum
   * changed, so an abandoned or edited cart never reuses a stale deposit (and its request_id).
   */
  private pruneStationDeposits(cart: CartState | null | undefined): void {
    if (this.stationDeposits.size === 0) return;
    const lines = new Map((cart?.items ?? []).map((item) => [item.id, item] as const));
    for (const lineId of [...this.stationDeposits.keys()]) {
      const item = lines.get(lineId);
      if (!item || stationDepositSignature(item) !== this.stationDepositSignatures.get(lineId)) {
        this.stationDeposits.delete(lineId);
        this.stationDepositSignatures.delete(lineId);
      }
    }
  }

  /**
   * The backend refused the deposit we sent (or its quote): drop the stored deposits of the
   * consumable lines so the next «Cobrar» opens the modal again. A missing quote
   * (STATION_BOOKING_023) is re-read first; the backend message toast stays.
   */
  private handleStationDepositRejection(error: unknown): void {
    if (stationDepositRejection(error) !== 'rejected') return;
    for (const { item } of consumableDepositLines(this.cartState())) {
      this.stationDeposits.delete(item.id);
      this.stationDepositSignatures.delete(item.id);
    }
    if (
      isStationQuoteMissingError(error) &&
      linesMissingStationCharge(this.cartState()).length > 0
    ) {
      this.cartService
        .refreshMissingStationCharges()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (stillMissing) => {
            if (stillMissing > 0) this.toastService.error(STATION_QUOTE_RETRY_MESSAGE);
          },
          error: () => this.toastService.error(STATION_QUOTE_RETRY_MESSAGE),
        });
    }
  }

  /** The sale went through: the deposits it carried are registered with the reservation. */
  private announceStationDeposits(): void {
    if (this.stationDeposits.size === 0) return;
    this.stationDeposits.clear();
    this.stationDepositSignatures.clear();
    this.toastService.success('Anticipo registrado');
  }

  onStationDepositConfirmed(deposit: DepositPaymentInput): void {
    const lineId = this.depositModalLineId;
    const submit = this.pendingDepositSubmit;
    if (lineId == null || !submit) return;
    this.stationDeposits.set(lineId, deposit);
    this.stationDepositSignatures.set(
      lineId,
      stationDepositSignature(this.cartState()?.items.find((item) => item.id === lineId)),
    );
    this.depositJustConfirmed = true;
    this.pendingDepositSubmit = null;
    this.depositModalLineId = null;
    this.depositModalOpen.set(false);
    // Next line with a deposit to collect, or the sale itself.
    this.onCollectorSubmit(submit);
  }

  onStationDepositClosed(): void {
    if (this.depositJustConfirmed) {
      this.depositJustConfirmed = false;
      return;
    }
    if (!this.pendingDepositSubmit) return;
    this.pendingDepositSubmit = null;
    this.depositModalLineId = null;
    this.toastService.warning(stationDepositSkippedMessage(this.depositModalMinimum, this.formatMoney));
  }

  private collectSerialsBeforeCharge(submit: PaymentSubmit): boolean {
    if (!this.needsImmediateSerialCapture(submit)) return false;
    if (this.pendingSerialSubmit) return true;
    const items = (this.cartState()?.items ?? []).filter(
      (item) => item.product.requires_serial_numbers === true,
    );
    const missing = items.filter((item) => {
      const choice = this.serialChoices.get(item.id);
      return !choice || choice.productId !== String(item.product.id) ||
        choice.variantId !== (item.variant_id ?? null) ||
        choice.quantity !== this.serialQuantity(item) ||
        choice.serialIds.length + choice.serialNumbers.length !== this.serialQuantity(item);
    });
    if (!missing.length) return false;
    this.pendingSerialSubmit = submit;
    this.serialQueue = missing;
    this.openNextSerialModal();
    return true;
  }

  private openNextSerialModal(): void {
    const item = this.serialQueue[0];
    if (!item) {
      const submit = this.pendingSerialSubmit;
      this.pendingSerialSubmit = null;
      this.serialModalOpen.set(false);
      if (submit) this.onCollectorSubmit(submit);
      return;
    }
    this.serialModalProductName.set(item.product.name);
    this.serialModalQuantity.set(this.serialQuantity(item));
    this.serialModalOptions.set([]);
    this.serialModalOpen.set(true);
    const session = this.cashRegisterService.getActiveSessionSnapshot();
    const locationId = session?.register?.location_id ?? session?.register?.location?.id;
    if (locationId == null) return; // Free-text capture remains available.
    this.serialModalLoading.set(true);
    this.serialNumbersService.listAvailable({
      product_id: Number(item.product.id),
      product_variant_id: item.variant_id,
      location_id: locationId,
    }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (rows) => {
        this.serialModalOptions.set(rows.map((row) => ({ value: row.id, label: row.serial_number })));
        this.serialModalLoading.set(false);
      },
      error: () => this.serialModalLoading.set(false),
    });
  }

  onSerialConfirmed(selection: { serialIds: number[]; freeTextSerials: string[] }): void {
    const item = this.serialQueue[0];
    if (!item) return;
    const serialIds = selection.serialIds;
    const serialNumbers = selection.freeTextSerials.map((serial) => serial.trim()).filter(Boolean);
    const quantity = this.serialQuantity(item);
    if (serialIds.length + serialNumbers.length !== quantity ||
        new Set(serialIds).size !== serialIds.length ||
        new Set(serialNumbers).size !== serialNumbers.length) {
      this.toastService.error(`Selecciona exactamente ${quantity} serial(es) distintos para ${item.product.name}.`);
      return;
    }
    this.serialChoices.set(item.id, {
      productId: String(item.product.id), variantId: item.variant_id ?? null,
      quantity, serialIds, serialNumbers,
    });
    this.serialQueue.shift();
    this.openNextSerialModal();
  }

  onSerialCancelled(): void {
    this.pendingSerialSubmit = null;
    this.serialQueue = [];
    this.serialModalOpen.set(false);
  }

  private cartWithConfirmedSerials(): CartState {
    const cart = withStationDeposits(this.cartState()!, this.stationDeposits);
    return {
      ...cart,
      items: cart.items.map((item) => {
        const choice = this.serialChoices.get(item.id);
        return choice && item.product.requires_serial_numbers &&
          choice.productId === String(item.product.id) &&
          choice.variantId === (item.variant_id ?? null) &&
          choice.quantity === this.serialQuantity(item)
          ? { ...item, serial_ids: choice.serialIds, serial_numbers: choice.serialNumbers }
          : item;
      }),
    };
  }
  // CP-POS-MODAL-SCOPE-001 / Phase F.11 — ordersService owns the flow/pay
  // endpoint that charges an EXISTING draft order. The payment-step is
  // shared between create-payment (processSaleWithPayment) and edit-then-
  // cobrar (flowPayOrder) flows, so we inject both and branch in onSubmit.
  private readonly ordersService = inject(StoreOrdersService);
  private readonly cartService = inject(PosCartService);
  private readonly toastService = inject(ToastService);
  private readonly integration = inject(PosRestaurantIntegrationService);
  private readonly walletService = inject(PosWalletService);
  private readonly wompiService = inject(WompiService);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  /** Política de propina configurada (manda la configuración, no la industria). */
  protected readonly tipPolicy = this.settingsFacade.tipPolicy;

  // ── Self-loaded payment methods (fallback) ───────────────────────────────
  private readonly loadedMethods = signal<PaymentMethod[]>([]);
  /** The self-load answered (with or without methods) or failed. */
  private readonly methodsSettled = signal<boolean>(false);
  readonly paymentMethods = computed<PaymentMethod[]>(() => {
    const provided = this.paymentMethodsInput();
    const base = provided && provided.length ? provided : this.loadedMethods();
    // Gating por processing_mode (réplica de checkout.service.getPaymentMethods):
    // delivery expone todos los modos (DIRECT + ONLINE + ON_DELIVERY); pickup /
    // mostrador / consumo en mesa ocultan ON_DELIVERY (cash_on_delivery).
    if (this.checkoutIntent() === 'delivery') return base;
    return base.filter(
      (m) =>
        m.processingMode !== 'ON_DELIVERY' &&
        m.type !== PaymentMethodType.CASH_ON_DELIVERY,
    );
  });

  // ── Internal processing state (was paymentState.isProcessing) ────────────
  private readonly processing = signal<boolean>(false);
  /** Combined processing state (internal cobro + external parent flag). */
  readonly isProcessing = computed<boolean>(
    () => this.processing() || this.externalProcessing(),
  );

  // ── Wallet ───────────────────────────────────────────────────────────────
  // Full WalletInfo kept locally to forward `wallet_id`; collector only needs
  // the available balance.
  readonly walletInfo = signal<WalletInfo | null>(null);

  // ── Wompi POST-submit polling state ──────────────────────────────────────
  private readonly submittedWompiSubMethod = signal<WompiSubMethod | null>(null);
  readonly wompiAwaitingPayment = signal(false);
  readonly wompiAwaitingMessage = signal('');
  private wompiPollingSubscription: Subscription | null = null;
  private wompiPaymentId: string | null = null;
  private wompiPaymentDbId: number | null = null;
  /** Montos guardados de la venta que espera a Wompi, para la confirmación. */
  private wompiSaleTotals: SavedSaleTotals = {};
  private wompiOrderId: number | null = null;
  private readonly saleTicket = inject(SaleTicketAutoPrintService);
  readonly wompiPollingState = signal<{
    active: boolean;
    attempts: number;
    maxAttempts: number;
  }>({ active: false, attempts: 0, maxAttempts: 60 });
  private wompiConfirmIntervalId: ReturnType<typeof setInterval> | null = null;

  // ── Settings-derived config (copied from the legacy interface) ───────────
  readonly cashRegisterEnabled = computed(
    () => this.settingsFacade.pos()?.cash_register?.enabled ?? false,
  );
  readonly autoCreateDefaultRegister = computed(
    () =>
      this.settingsFacade.pos()?.cash_register?.auto_create_default_register ??
      false,
  );
  readonly enableScheduleValidation = computed(
    () => this.settingsFacade.pos()?.enable_schedule_validation ?? false,
  );
  /**
   * Touch keypad: shown unless the store turned it off (a missing key keeps it
   * visible). Mobile never shows it (the collector hides it under 768px and the
   * system keyboard is used).
   */
  readonly showOnscreenKeypad = computed(() =>
    isOnscreenKeypadEnabled(this.settingsFacade.pos()),
  );
  /**
   * Abono is offered only for a new contado sale charged at the counter: not
   * for edited/adopted orders, table bills, delivery, withholding or an
   * immediate serialized hand-over (the backend rejects them). A reservation
   * cart always allows a deposit below the total.
   */
  readonly partialAllowed = computed<boolean>(() => {
    const cart = this.cartState();
    if (!cart) return false;
    const adopted = isAdoptedOrEditedOrder(this.editingOrderId(), cart.linkedOrderId);
    if (adopted) return false;
    if (this.reservationContext()) return true;
    if (!this.autoExecute()) return false;
    if (this.checkoutIntent() === 'delivery') return false;
    if (this.tableId() != null || this.sessionId() != null) return false;
    if ((Number(cart.summary?.withholdingAmount ?? 0) || 0) > 0) return false;
    if (
      this.needsImmediateSerialCapture({ mode: 'contado' }) &&
      cart.items.some((item) => item.product.requires_serial_numbers)
    ) {
      return false;
    }
    return true;
  });
  /**
   * Legacy `settings.pos.default_payment_form` ('contado' | 'credito'). Seeds
   * the collector's `initialMode`. `PosSettings` doesn't type this key, so we
   * read it defensively.
   */
  readonly defaultPaymentForm = computed<PaymentMode>(() => {
    // Conserva las condiciones de la venta a crédito que reemplaza.
    if (this.replacesCreditSale()) return 'credito';
    const form = (
      this.settingsFacade.pos() as { default_payment_form?: string } | null
    )?.default_payment_form;
    return form === 'credito' ? 'credito' : 'contado';
  });
  readonly businessHours = computed<Record<string, BusinessHours>>(
    () => (this.settingsFacade.pos()?.business_hours as any) ?? {},
  );

  // ── Collector input adapters ─────────────────────────────────────────────
  /** Customer shape the collector expects (id only). */
  readonly collectorCustomer = computed<{ id: number | string } | null>(() => {
    const c = this.cartState()?.customer;
    return c ? { id: c.id } : null;
  });
  /** Wallet balance forwarded to the collector (available balance). */
  readonly collectorWalletInfo = computed<{ balance: number } | null>(() => {
    const w = this.walletInfo();
    return w ? { balance: w.available } : null;
  });
  /**
   * QUI-576 — retención que el cliente agente retenedor practica sobre ESTE
   * cobro (preview del backend). Una venta POS de contado cobra el neto; la
   * regla de cuándo aplica vive en `resolvePosWithholdingToCollect`.
   */
  readonly withholdingToCollect = computed<number>(() => {
    const collector = this.collector();
    const mode = collector?.mode() ?? null;
    const multiEnabled = collector?.multiEnabled() ?? false;
    const legs = multiEnabled ? (collector?.legs() ?? []) : [];
    const method = collector?.selectedMethod() ?? null;
    // Misma decisión de ruta que el submit (P1-1): neto sólo si el cobro va
    // a `POST /store/payments/pos`.
    const { route } = this.resolveChargeRoute({
      mode,
      multiLegs: legs.length >= 2 ? legs : null,
      tip: collector?.tipAmount() ?? 0,
      methodType: legs.length === 1 ? legs[0].methodType : method?.type,
    });
    return resolvePosWithholdingToCollect({
      withholding: Number(this.cartState()?.summary?.withholdingAmount ?? 0) || 0,
      usesPosPaymentsEndpoint: route === 'pos_payments',
      mode,
      multiEnabled,
      multiLegs: legs,
      method,
    });
  });
  /**
   * Amount charged by the collector: override (delivery total+shipping) ?? cart
   * total, menos la retención sufrida del cobro de contado (QUI-576).
   */
  readonly effectiveAmount = computed<number>(() =>
    applyPosWithholding(
      this.amountOverride() ?? (this.cartState()?.summary?.total || 0),
      this.withholdingToCollect(),
    ),
  );
  /**
   * QUI-1160 (PR #1683 P1-2): a new counter sale with nothing of value ($0
   * total, $0 subtotal, no discount) finishes without a payment method. Only a
   * new sale charged here: not an edited or adopted order, a table bill or a
   * delivery. The backend applies the same rule; a 100 % coupon keeps its method.
   */
  readonly allowNoCharge = computed<boolean>(() => {
    const cart = this.cartState();
    const summary = cart?.summary;
    if (!cart || !summary || cart.items.length === 0) return false;
    return (
      this.autoExecute() &&
      this.checkoutIntent() !== 'delivery' &&
      this.editingOrderId() == null &&
      cart.linkedOrderId == null &&
      this.tableId() == null &&
      this.sessionId() == null &&
      Number(summary.total) === 0 &&
      Number(summary.subtotal) === 0 &&
      Number(summary.discountAmount ?? 0) === 0
    );
  });
  /**
   * QUI-1528: a coupon or discount leaves a new counter sale in $0. It finishes
   * without asking for a method or amount and records a $0 payment. An open
   * table bill is excluded (the table may owe more than this cart), and so are
   * saved orders, which finish from their detail.
   */
  readonly allowZeroPayment = computed<boolean>(() => {
    const cart = this.cartState();
    const summary = cart?.summary;
    if (!cart || !summary || cart.items.length === 0) return false;
    return (
      this.autoExecute() &&
      this.checkoutIntent() !== 'delivery' &&
      this.editingOrderId() == null &&
      cart.linkedOrderId == null &&
      this.sessionId() == null &&
      Number(summary.total) === 0 &&
      Number(summary.subtotal) > 0
    );
  });
  /**
   * QUI-1528: why a $0 total is not finished here and where it closes. A saved
   * order closes with «Finalizar Orden» in its detail, and an open table bill
   * with «Cerrar mesa»; products not saved in that bill do not say what it owes,
   * so the hint does not send the cashier to close it. A home delivery closes
   * through its dispatch: no hint.
   */
  private readonly zeroTotalHint = computed<string | null>(() => {
    const cart = this.cartState();
    if (!cart || cart.items.length === 0) return null;
    if (this.checkoutIntent() === 'delivery') return null;
    const saved = this.editingOrderId() != null || cart.linkedOrderId != null;
    if (this.sessionId() != null) {
      if (!saved) return 'La mesa tiene una cuenta abierta: no se puede finalizar en $0 desde aquí';
      return cart.hasUnsavedChanges
        ? 'La cuenta queda en $0: guárdala y ciérrala con «Cerrar mesa» en Mesas'
        : 'La cuenta queda en $0: ciérrala con «Cerrar mesa» en Mesas';
    }
    if (saved) {
      if (this.tableId() != null) return null;
      return cart.hasUnsavedChanges
        ? 'La orden queda en $0: guárdala y ciérrala con «Finalizar Orden» en su detalle'
        : 'La orden queda en $0: ciérrala con «Finalizar Orden» en su detalle';
    }
    // Fully discounted, but no direct method can record the $0 payment.
    return this.allowZeroPayment() && !this.noCharge() && !this.awaitingDefaultMethod()
      ? 'Para finalizar en $0, activa Efectivo u otro medio de pago directo en la tienda'
      : null;
  });
  /** True while the collector has nothing to charge («Sin costo» or full discount). */
  readonly noCharge = computed<boolean>(() => this.collector()?.noChargeActive() ?? false);
  /**
   * Base de la propina, la misma del servidor según a dónde va el cobro. La
   * venta nueva usa los productos con impuesto antes del descuento; una orden ya
   * guardada (`flow/pay`), su subtotal + impuesto guardados.
   */
  readonly tipBase = computed<number>(() => {
    const cart = this.cartState();
    const collector = this.collector();
    const legs = collector?.multiEnabled() ? collector.legs() : [];
    const { route } = this.resolveChargeRoute({
      mode: collector?.mode() ?? null,
      multiLegs: legs.length >= 2 ? legs : null,
      // La propina no decide entre venta nueva y orden guardada.
      tip: 0,
      methodType: legs.length === 1 ? legs[0].methodType : collector?.selectedMethod()?.type,
    });
    return route === 'pos_payments'
      ? grossBeforeDiscount(cart?.summary)
      : (cart?.savedTipBase ?? unsavedOrderTipBase(cart?.summary));
  });

  // ── Footer-facing collector projections (read by the shell) ──────────────
  readonly tipAmount = computed<number>(() => {
    const collector = this.collector();
    return collector?.mode() === 'contado' && collector.config().allowTip
      ? collector.tipAmount()
      : 0;
  });
  readonly mode = computed<PaymentMode | undefined>(() => this.collector()?.mode());
  readonly isWompiSelected = computed<boolean>(
    () => this.collector()?.isWompiSelected() ?? false,
  );
  readonly selectedMethodType = computed<string | null>(
    () => this.collector()?.selectedMethod()?.type ?? null,
  );
  /**
   * R7 — the POS default method is not chosen yet only because the payment
   * methods are still loading (first sale after opening the POS, slow
   * network). The shell lets the quick sale wait for it instead of treating
   * the missing method as a validation error.
   */
  readonly awaitingDefaultMethod = computed<boolean>(() => {
    if (this.selectedMethodType() !== null) return false;
    const provided = this.paymentMethodsInput();
    return !(provided && provided.length) && !this.methodsSettled();
  });
  /** Several payment legs (multipago): never the one-method quick sale (R7). */
  readonly multiEnabled = computed<boolean>(
    () => this.collector()?.multiEnabled() ?? false,
  );
  readonly canSubmit = computed<boolean>(
    () => this.collector()?.canSubmit() ?? false,
  );

  // ── Primary action (published to the shell footer) ───────────────────────
  readonly cta = computed<PosPaymentCta>(() => {
    const c = this.collector();
    const fmt = this.formatMoney;
    const reservation = this.reservationContext();
    const disabledByState = !c || !c.canSubmit() || this.isProcessing();
    const total = c?.effectiveTotal() ?? this.effectiveAmount();
    const paid = c?.paidAmount() ?? total;
    const partial = c?.isPartialPayment() ?? false;
    let hint: string | null = null;
    if (c && !c.canSubmit()) {
      if (total === 0 && this.zeroTotalHint()) {
        hint = this.zeroTotalHint();
      } else if (c.mode() === 'credito') {
        hint = !c.customer() ? 'Selecciona un cliente para vender a crédito' : null;
      } else if (c.bankAccountHint()) {
        hint = c.bankAccountHint();
      } else if (c.amountEditable() && !(c.cashReceived() > 0)) {
        hint = 'Ingresa el monto recibido';
      } else if (c.nonCashOverTotal()) {
        hint = 'Solo el efectivo puede superar el total';
      }
    }
    if (c?.mode() === 'credito') {
      return { label: 'Crear venta a crédito', disabled: disabledByState, hint, kind: 'credit' };
    }
    if (reservation) {
      if (c?.noChargeActive()) {
        return { label: 'Reservar y finalizar', disabled: disabledByState, hint, kind: 'reserve' };
      }
      return partial
        ? { label: `Reservar y cobrar anticipo ${fmt(paid)}`, disabled: disabledByState, hint, kind: 'reserve-deposit' }
        : { label: `Reservar y cobrar ${fmt(total)}`, disabled: disabledByState, hint, kind: 'reserve' };
    }
    if (partial) {
      return { label: 'Crear orden abonada', disabled: disabledByState, hint: hint ?? 'Pagas menos del total', kind: 'partial' };
    }
    return {
      label: c?.noChargeActive() ? 'Finalizar venta' : `Cobrar ${fmt(total)}`,
      disabled: disabledByState,
      hint,
      kind: 'pay',
    };
  });
  private lastCtaKey = '';

  // ── Abono confirmation dialog ───────────────────────────────────────────
  readonly partialDialogOpen = signal(false);
  readonly partialTotal = signal(0);
  readonly partialPaid = signal(0);
  readonly partialBalance = computed<number>(() => Math.max(0, this.partialTotal() - this.partialPaid()));
  private pendingPartialSubmit: PaymentSubmit | null = null;
  protected readonly formatAmount = (amount: number): string => this.currencyFormat.format(amount);

  /** «Verificar pago»: close and keep editing. */
  onPartialVerify(): void {
    this.pendingPartialSubmit = null;
    this.partialDialogOpen.set(false);
  }

  /** «Crear orden abonada»: send the abono. */
  onPartialConfirm(): void {
    const submit = this.pendingPartialSubmit;
    this.pendingPartialSubmit = null;
    this.partialDialogOpen.set(false);
    if (submit) this.onCollectorSubmit(submit, true);
  }

  // ── Sub-wizard (stepped) projections + footer driver ─────────────────────
  /** Current collector sub-step index (0-based; 0 while unmounted). */
  readonly subStep = computed<number>(() => this.collector()?.subStep() ?? 0);
  /** Index of the first sub-step after the mode picker (Método / Plan). */
  readonly modoOffset = computed<number>(() => this.collector()?.modoOffset() ?? 0);
  /** Index of the Monto sub-step (contado). */
  readonly montoIndex = computed<number>(() => this.collector()?.montoIndex() ?? 1);
  /** Display name of the selected payment method (null until one is picked). */
  readonly selectedMethodName = computed<string | null>(
    () => this.collector()?.selectedMethod()?.name ?? null,
  );

  /**
   * The POS collector is a single section (variant `pos-flat`): there are no
   * sub-steps left to walk. Kept for the shell footer contract.
   */
  readonly hasPendingSubSteps = computed<boolean>(() => false);
  readonly canAdvanceSubStep = computed<boolean>(() => false);

  goToSubStep(index: number): void {
    this.collector()?.goToSubStep(index);
  }

  attemptPrevSubStep(): boolean {
    return false;
  }

  /**
   * Footer driver kept for the current shell. Single section: there is nothing
   * to advance, so it returns `true` ONLY when the gate is closed (after naming
   * what is missing) and `false` otherwise, so the shell's next call
   * (`triggerSubmit`) runs the charge in the SAME click. The old 450 ms
   * `advancePending` window that swallowed the first "Cobrar" is gone: the
   * double-submit protection is `processing()` (see `onCollectorSubmit`) plus
   * the collector's `isProcessing` gate.
   */
  advanceSubStepOrConfirm(): boolean {
    const c = this.collector();
    if (!c) return false;
    if (!c.canSubmit()) {
      c.flashValidation();
      return true;
    }
    return false;
  }

  /**
   * Primary action for the shell footer: charges, or opens the abono
   * confirmation. A closed gate names what is missing instead of staying mute.
   */
  requestSubmit(): void {
    const c = this.collector();
    if (!c) return;
    if (!c.canSubmit()) {
      c.flashValidation();
      return;
    }
    c.triggerSubmit();
  }

  /**
   * Proxy del feedback de validación del collector para el shell y para este
   * step. Nombra el primer dato que falta en el sub-paso activo en vez de
   * dejar el clic sin respuesta.
   */
  flashValidation(): void {
    this.collector()?.flashValidation();
  }

  /** Bubbled for the shell contract; the single section never confirms an amount. */
  onCollectorAmountConfirmed(): void {
    this.amountConfirmed.emit();
  }

  constructor() {
    // Publish the primary action to the shell (deduplicated).
    effect(() => {
      const cta = this.cta();
      untracked(() => {
        const key = JSON.stringify(cta);
        if (key === this.lastCtaKey) return;
        this.lastCtaKey = key;
        this.ctaChange.emit(cta);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.wompiPollingSubscription?.unsubscribe();
      this.stopWompiConfirmPolling();
    });
    // Credit sales cannot be anonymous — that flag is owned by the shell; the
    // step only reads `isAnonymous` as an input, so no local effect is needed.

    // A stored station deposit belongs to its cart line: drop it when the line goes away or changes.
    effect(() => {
      const cart = this.cartState();
      untracked(() => this.pruneStationDeposits(cart));
    });

    // POS default: preselect Efectivo when available, else Transferencia, else
    // nothing — so a cashier can complete a default sale with Enter only. Runs
    // whenever the collector (re)mounts or methods resolve while nothing is
    // selected; never overrides an explicit operator choice. advance:false keeps
    // the Método sub-step visible with the default highlighted.
    effect(() => {
      const collector = this.collector();
      const methods = this.paymentMethods();
      const selected = collector?.selectedMethod();
      if (!collector || methods.length === 0 || selected) return;
      untracked(() => {
        const enabled = methods.filter((m) => m.enabled !== false);
        const pick =
          this.preferredMethod(enabled) ??
          enabled.find((m) => m.type === PaymentMethodType.CASH) ??
          enabled.find((m) => m.type === PaymentMethodType.BANK_TRANSFER) ??
          null;
        if (pick) collector.selectMethod(pick, { advance: false });
      });
    });

    // QUI-1224 — con el cobro ya abierto antes, cambiar la forma de pago en el
    // encabezado la cambia también aquí. Se aplica una vez por elección: lo que
    // el cajero escoja después dentro del cobro se respeta.
    let appliedPreferredId: string | null = null;
    effect(() => {
      const preferredId = this.preferredMethodId();
      const collector = this.collector();
      const methods = this.paymentMethods();
      if (preferredId === null) {
        // «Se elige al cobrar» en la misma venta: se suelta la que puso el
        // encabezado y el efecto anterior propone la de siempre.
        untracked(() => {
          const appliedId = appliedPreferredId;
          appliedPreferredId = null;
          if (
            appliedId !== null &&
            this.cartState()?.items?.length &&
            String(collector?.selectedMethod()?.id) === appliedId
          ) {
            collector?.selectedMethod.set(null);
          }
        });
        return;
      }
      if (!collector || methods.length === 0 || preferredId === appliedPreferredId) return;
      untracked(() => {
        appliedPreferredId = preferredId;
        const pick = this.preferredMethod(methods.filter((m) => m.enabled !== false));
        if (pick && String(collector.selectedMethod()?.id) !== preferredId) {
          collector.selectMethod(pick, { advance: false });
        }
      });
    });
  }

  private preferredMethod(methods: PaymentMethod[]): PaymentMethod | null {
    const id = this.preferredMethodId();
    return id === null ? null : (methods.find((m) => String(m.id) === id) ?? null);
  }

  ngOnInit(): void {
    const provided = this.paymentMethodsInput();
    if (!provided || provided.length === 0) {
      this.loadPaymentMethods();
    }
  }

  private loadPaymentMethods(): void {
    this.paymentService
      .getPaymentMethods()
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.methodsSettled.set(true)),
      )
      .subscribe((methods) => this.loadedMethods.set(methods));
  }

  // ── Public API used by the shell footer ──────────────────────────────────
  triggerSubmit(): void {
    this.collector()?.triggerSubmit();
  }

  // ── Business hours gate (copied verbatim) ────────────────────────────────
  private isWithinBusinessHours(): boolean {
    if (!this.enableScheduleValidation()) {
      return true;
    }

    const now = new Date();
    const dayNames = [
      'sunday',
      'monday',
      'tuesday',
      'wednesday',
      'thursday',
      'friday',
      'saturday',
    ];
    const currentDayName = dayNames[now.getDay()];
    const todayHours = this.businessHours()?.[currentDayName];

    if (!todayHours) {
      return true;
    }

    const currentTime = now.getHours() * 60 + now.getMinutes();

    if (todayHours.blocks && todayHours.blocks.length > 0) {
      for (const block of todayHours.blocks) {
        if (block.open === 'closed' || block.close === 'closed') continue;
        const [oH, oM] = block.open.split(':').map(Number);
        const [cH, cM] = block.close.split(':').map(Number);
        if (currentTime >= oH * 60 + oM && currentTime <= cH * 60 + cM)
          return true;
      }
      return false;
    }

    if (todayHours.open === 'closed' || todayHours.close === 'closed') {
      return false;
    }

    const [openHour, openMinute] = todayHours.open.split(':').map(Number);
    const [closeHour, closeMinute] = todayHours.close.split(':').map(Number);
    const openTime = openHour * 60 + openMinute;
    const closeTime = closeHour * 60 + closeMinute;

    return currentTime >= openTime && currentTime <= closeTime;
  }

  // ── Wallet lookup (collector output) ─────────────────────────────────────
  onWalletLookup(e: { id: number | string }): void {
    this.walletInfo.set(null);
    this.walletService
      .getCustomerWallet(Number(e.id))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (wallet) => {
          this.walletInfo.set(wallet);
          if (!wallet || wallet.available <= 0) {
            this.toastService.warning(
              'El cliente no tiene saldo disponible en su wallet',
            );
          }
        },
        error: () => {
          this.walletInfo.set(null);
          this.toastService.error('Error al consultar wallet del cliente');
        },
      });
  }

  /**
   * cod-auto-invoicing S3 — with POS auto-emission on, choosing «contra
   * entrega» in contado switches the sale to free credit and tells the cashier
   * why. Non-blocking: without a real customer or the flag, nothing changes.
   */
  onCollectorMethodSelected(method: { type?: string | null } | null): void {
    const collector = this.collector();
    if (!collector) return;
    const switchToCredit = shouldSwitchCodToFreeCredit({
      methodType: method?.type ?? null,
      mode: collector.mode(),
      autoEmit: Boolean(this.settingsFacade.settings()?.invoicing?.pos?.auto_emit ?? false),
      hasRealCustomer: !this.isAnonymous() && !this.isAlias() && !!this.cartState()?.customer,
    });
    if (switchToCredit && collector.switchToFreeCredit()) {
      this.toastService.info(COD_FREE_CREDIT_NOTICE);
    }
  }

  // ── QUI-992 — missing register recovery ─────────────────────────────────
  readonly registerModalOpen = signal(false);
  private resolvingRegister = false;
  private pendingAfterRegister: (() => void) | null = null;

  /**
   * Called only when no register is stored (e.g. a re-login cleared
   * localStorage). Recovers it from the open cash session and retries the
   * charge; with no session either, opens the register picker instead of
   * dead-ending with a toast, and saving it resumes the charge.
   */
  private recoverMissingRegister(retry: () => void): void {
    if (this.resolvingRegister) return;
    this.resolvingRegister = true;
    void this.cashRegisterService
      .resolveRegisterId()
      .catch(() => null)
      .then((registerId) => {
        this.resolvingRegister = false;
        if (registerId && localStorage.getItem('pos_register_id')) {
          retry();
          return;
        }
        this.pendingAfterRegister = retry;
        this.registerModalOpen.set(true);
      });
  }

  onRegisterSaved(): void {
    const pending = this.pendingAfterRegister;
    this.pendingAfterRegister = null;
    this.registerModalOpen.set(false);
    pending?.();
  }

  onRegisterModalClosed(): void {
    this.pendingAfterRegister = null;
    this.registerModalOpen.set(false);
  }

  /** QUI-1284 — lleva el foco al código solo si es obligatorio y falta. */
  focusSellerCode(): boolean {
    return (
      !this.sellerCode.ready() && (this.sellerCodeField()?.focus() ?? false)
    );
  }

  /**
   * QUI-1284 — el cobro espera a que el código esté confirmado. Si estaba a
   * medio confirmar, se muestra el nombre y el cajero cobra al verlo.
   */
  private async confirmSellerCode(): Promise<void> {
    if (await this.sellerCode.confirm()) {
      this.toastService.info(
        `Vendedor: ${this.sellerCode.sellerName()}. Confirma el cobro.`,
      );
      return;
    }
    this.sellerCodeField()?.focus();
  }

  // ── The single collector submit handler (all POS gates preserved) ────────
  //
  onCollectorSubmit(submit: PaymentSubmit, partialConfirmed = false): void {
    if (this.processing()) return;
    if (!this.cartState()) return;
    // El cupón se está recalculando: el total de la pantalla todavía es el de antes.
    if (this.cartService.couponBlocksCharge()) return;
    if (!this.sellerCode.ready()) {
      void this.confirmSellerCode();
      return;
    }
    // Abono: confirm first (never for reservations, where a deposit is expected).
    if (submit.partial && !partialConfirmed && !this.reservationContext()) {
      this.pendingPartialSubmit = submit;
      this.partialTotal.set(this.collector()?.effectiveTotal() ?? this.effectiveAmount());
      this.partialPaid.set(submit.paidAmount ?? 0);
      this.partialDialogOpen.set(true);
      return;
    }
    if (this.autoExecute() && this.checkoutIntent() === 'pickup' &&
        this.fulfillment() === 'entrega' && this.tableId() == null && this.sessionId() == null &&
        this.cartState()!.items.some((item) => item.product.requires_serial_numbers) &&
        (submit.mode === 'credito' || submit.method?.type === 'wompi' ||
          submit.method?.type === 'wallet' ||
          (submit.method?.original as any)?.system_payment_method?.processing_mode === 'ON_DELIVERY')) {
      this.toastService.error(
        'Los productos con serial para llevar requieren pago inmediato en caja. Elige efectivo, tarjeta o transferencia; para cobrar después usa un envío con remisión.',
      );
      return;
    }
    if (this.collectSerialsBeforeCharge(submit)) return;

    // Defensa de profundidad (NO confiar sólo en el collector): con la política
    // de propina inactiva neutralizamos explícitamente los cuatro campos.
    if (!isTipPolicyActive(this.settingsFacade.tipPolicy())) {
      submit.tip = undefined;
      submit.tipType = undefined;
      submit.tipValue = undefined;
      submit.tipWaiterId = null;
    }

    // T1 — la propina (monto + tipo + valor + mesero) ya viene
    // en el payload del collector (`tip`, `tipType`, `tipValue`,
    // `tipWaiterId`); este step NO la sobrescribe. La tarjeta
    // única de propina es la del collector.


    // Deferred execution (delivery pay-now): don't process here. Emit the raw
    // payload so the shipping step folds it into a single processShippingSale.
    // Business-hours / cash-register gates are intentionally skipped — the
    // legacy shipping flow (confirmShipping) never enforced them.
    if (!this.autoExecute()) {
      // A station schedule whose deposit quote was never read cannot tell whether it needs the deposit.
      if (this.cartState()?.linkedOrderId == null && linesMissingStationCharge(this.cartState()).length > 0) {
        this.refreshStationQuotesThenResume(submit);
        return;
      }
      const blocker = consumableDepositOffCounterBlocker(this.cartState(), this.formatMoney);
      if (blocker) {
        this.toastService.error(blocker);
        return;
      }
      this.paymentReady.emit(submit);
      return;
    }

    // Credito plan creation.
    if (submit.mode === 'credito') {
      this.runCreditSale(submit.credit ?? null, submit);
      return;
    }

    // ── Contado (cash / card / transfer / wompi / wallet) ──
    const method = submit.method;

    // Non-anonymous sales require a customer (defensive — the collector gates
    // this via requireCustomer).
    // QUI-737 (B.4) — el modo alias es otra salida legítima de "sin cliente":
    // no requiere customer. Si llega a Cobro sin alias escrito, lo pedimos.
    if (this.isAlias() && !this.customerAlias().trim()) {
      this.toastService.info(
        'Ingresa un nombre o referencia para identificar la venta',
      );
      return;
    }
    if (!this.isAnonymous() && !this.isAlias() && !this.cartState()!.customer) {
      this.toastService.info('Seleccione un cliente para continuar');
      this.requestCustomer.emit();
      return;
    }

    let register_id = localStorage.getItem('pos_register_id');
    if (
      !register_id &&
      (!this.cashRegisterEnabled() || this.autoCreateDefaultRegister())
    ) {
      register_id = 'DEFAULT-POS';
      localStorage.setItem('pos_register_id', register_id);
    }
    if (!register_id) {
      this.recoverMissingRegister(() => this.onCollectorSubmit(submit));
      return;
    }

    if (!this.isWithinBusinessHours()) {
      const dayNames = [
        'Domingo',
        'Lunes',
        'Martes',
        'Miércoles',
        'Jueves',
        'Viernes',
        'Sábado',
      ];
      const today = dayNames[new Date().getDay()];
      this.toastService.show({
        variant: 'error',
        title: 'Fuera del horario de atención',
        description: `El POS está cerrado. Hoy ${today} no se permite realizar ventas fuera del horario configurado.`,
      });
      return;
    }

    // QUI-1193: the station deposit is collected last, after the customer, register and business-hours
    // checks, so the cashier never takes the money for a sale that is refused right after.
    if (this.gateStationDeposit(submit)) return;

    this.processing.set(true);

    const isWompi = method.type === 'wompi';
    this.submittedWompiSubMethod.set(submit.wompi?.subMethod ?? null);

    const payment_request: any = {
      orderId: 'ORDER_' + Date.now(),
      amount: this.cartState()!.summary.total,
      paymentMethod: method,
      cashReceived: submit.amountReceived,
      reference: submit.reference,
      isAnonymousSale: this.isAnonymous(),
      // QUI-737 (B.4) — el alias viaja con el pago; nunca ''.
      customer_alias: this.isAlias()
        ? this.customerAlias().trim() || undefined
        : undefined,
      // QUI-728 (E.1) — el selector de cuentas del collector emite bankAccountId;
      // viaja con el pago para que el POS persista payments.bank_account_id en
      // processPosPaymentTransaction (CreatePosPaymentDto).
      bank_account_id: submit.bankAccountId,
      // QUI-1160: nothing to charge; the service sends no payment method.
      ...(submit.noCharge === true ? { noCharge: true } : {}),
      ...(submit.tip != null && submit.tip > 0
        ? {
            tip_amount: submit.tip,
            tip_type: submit.tipType,
            tip_value: submit.tipValue,
            tip_waiter_id: submit.tipWaiterId ?? undefined,
          }
        : {}),
    };

    // Cobro multimétodo de contado: con 2+ tramos el payload lleva
    // `payments[]` y el servicio omite las claves escalares de método (el
    // backend prefiere `payments[]`). Con 1 tramo, el payload escalar es
    // idéntico al actual.
    const isPartial = submit.partial === true && !!submit.legs?.length;
    const multiLegs =
      submit.legs && (submit.legs.length >= 2 || isPartial) ? submit.legs : null;
    if (multiLegs) {
      payment_request.payments = toPosPaymentLegs(multiLegs);
      if (isPartial) payment_request.is_partial_payment = true;
      if (multiLegs.some((leg) => leg.methodType === PaymentMethodType.WALLET)) {
        const signature = JSON.stringify({
          customerId: this.cartState()?.customer?.id ?? null,
          linkedOrderId: this.editingOrderId() ?? this.cartState()?.linkedOrderId ?? null,
          items: this.cartState()?.items.map((item) => [item.product.id, item.quantity, item.totalPrice]),
          legs: payment_request.payments,
          tip: submit.tip ?? 0,
        });
        if (signature !== this.walletMultiAttemptSignature) {
          this.walletMultiAttemptSignature = signature;
          this.walletMultiAttemptKey = randomUuid();
        }
        payment_request.idempotencyKey = this.walletMultiAttemptKey;
      }
    }

    if (method.type === 'wallet' && this.walletInfo()) {
      payment_request.metadata = { walletId: this.walletInfo()?.wallet_id };
    }
    if (isWompi && submit.wompi) {
      payment_request.metadata = {
        ...payment_request.metadata,
        wompiPaymentMethod: submit.wompi.payload,
      };
    }

    // CP-POS-MODAL-SCOPE-001 / Phase F.11 — branch on editingOrderId.
    // When set, we are charging an EXISTING draft order that the cashier
    // edited via PUT /editor; the backend expects POST /flow/pay (which
    // atomically promotes the draft and charges it), NOT processSaleWithPayment
    // (which would create a SECOND order).
    const editingId = this.editingOrderId();
    const selectedCart = this.cartWithConfirmedSerials();
    // QUI-576 (P1-1) — misma decisión que `withholdingToCollect`.
    const { route, immediateSerials, walletMultiInExistingOrder } =
      this.resolveChargeRoute({
        mode: submit.mode,
        multiLegs,
        tip: submit.tip ?? 0,
        methodType: method.type,
      });
    const charge = (): Observable<PosSalePaymentResponse> => route === 'existing_digital_tip' && editingId != null
      ? this.paymentService.whenOrderSaved(selectedCart, editingId, () =>
          this.paymentService.processExistingDigitalTip(selectedCart, payment_request, editingId))
      : route === 'flow_pay' && editingId != null
      ? this.paymentService.whenOrderSaved(selectedCart, editingId, () => this.ordersService.flowPayOrder(String(editingId), {
          store_payment_method_id: method.id,
          payment_type: 'direct',
          amount: this.cartState()!.summary.total + (submit.tip ?? 0),
          amount_received: submit.amountReceived,
          ...(submit.bankAccountId != null ? { bank_account_id: submit.bankAccountId } : {}),
          ...this.sellerCode.payload(),
          ...(submit.tip != null && submit.tip > 0
            ? {
                tip_amount: submit.tip,
                tip_type: submit.tipType,
                tip_value: submit.tipValue,
                tip_waiter_id: submit.tipWaiterId ?? undefined,
              }
            : { tip_amount: 0, tip_type: 'fixed', tip_value: 0 }),
          // Multimétodo: `PayOrderDto` exige el escalar pero el backend
          // prefiere `payments[]` cuando llega. Se adjunta, no se sustituye.
          ...(multiLegs ? { payments: toPosPaymentLegs(multiLegs) } : {}),
        } as any))
      : this.paymentService.processSaleWithPayment(
          editingId && (immediateSerials || walletMultiInExistingOrder)
            ? { ...selectedCart, linkedOrderId: editingId }
            : selectedCart,
          payment_request,
          'current_user',
          this.sessionId() ?? null,
          this.tableId() ?? null,
          // QUI-653 — 'Para llevar' de la orden hacia `order_items.is_takeaway`.
          this.takeawayOrder(),
          immediateSerials || walletMultiInExistingOrder,
          this.deliveryType(),
        );

    // Sin cuenta propia en la mesa, el servidor usaría la que esté abierta allí:
    // se comprueba en este momento que no sea de otra persona. `flow/pay` y la
    // propina digital cobran una orden ya guardada y no envían la mesa.
    const tableId = this.tableId();
    const sendsTable = route !== 'flow_pay' && route !== 'existing_digital_tip';
    const obs = tableId != null && this.sessionId() == null && sendsTable
      ? this.integration
          .ensureTableIsFree(tableId, editingId ?? selectedCart.linkedOrderId ?? null)
          .pipe(switchMap(charge))
      : charge();

    // Una orden adoptada no entra como venta del POS, salvo con seriales o monedero
    // combinado: si se factura al cobrar lo dice la orden.
    const posSale =
      sendsTable &&
      (selectedCart.linkedOrderId == null || immediateSerials || walletMultiInExistingOrder);

    // Una orden guardada queda cobrada aunque se salga antes de la respuesta.
    const savedOrderId = editingId ?? selectedCart.linkedOrderId ?? null;
    const charge$ = savedOrderId == null
      ? obs
      : obs.pipe(
          this.saleTicket.recoverLostCharge(savedOrderId, { invoicesNow: posSale }),
          tap((response) => this.printAfterLeaving(savedOrderId, response, posSale)),
          finishInBackground(),
        );

    charge$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (response) => {
          // CP-POS-MODAL-SCOPE-001 / Phase F.11 — flowPayOrder's response
          // shape (PayOrderResponse) does NOT carry a top-level `success`
          // flag; treat any non-thrown response as success. processSaleWithPayment
          // returns `{success: true/false, ...}` so we honor its flag.
          const isSuccess = response.success ?? (editingId ? !!response?.order : false);
          if (isSuccess) {
            if (
              isWompi &&
              response.nextAction &&
              response.nextAction.type !== 'none'
            ) {
              this.handleWompiNextAction(response);
              return;
            }

            this.processing.set(false);
            this.walletMultiAttemptKey = null;
            this.walletMultiAttemptSignature = null;
            this.announceStationDeposits();
            if (
              !editingId &&
              response.order?.payment_status === 'succeeded' &&
              response.previous_table_status === 'cleaning'
            ) {
              this.toastService.warning(
                ERROR_MESSAGES['TABLE_REOPENED_FROM_CLEANING_001'],
                undefined,
                5000,
              );
            }
            // Multimétodo: `pos.component` arma la confirmación esparciendo
            // `paymentData.order`, así que el desglose viaja colgado de la
            // orden (único canal en alcance hacia el tiquete).
            const ticketPayments = this.resolveTicketPayments(response, submit);
            this.paymentCompleted.emit({
              success: true,
              order: {
                ...response.order,
                ...(ticketPayments ? { payments: ticketPayments } : {}),
                // Al cobrar una orden guardada la señal viene fuera de la orden (QUI-1488).
                ...((response as { awaiting_transfer?: boolean }).awaiting_transfer ? { awaiting_transfer: true } : {}),
                // El desglose del tiquete no lleva los ids: la confirmación sigue esta transferencia.
                ...(response.awaiting_transfer || response.order?.awaiting_transfer
                  ? { transfer_charge: { payment: response.payment, payments: response.payments } }
                  : {}),
                // Una orden adoptada no factura al cobrar: al cerrar la ventana no se espera su factura.
                ...(posSale ? {} : { invoices_now: false }),
              },
              payment: response.payment,
              // QUI-576 — retención sufrida: explica Total vs lo cobrado.
              withholding: response.withholding,
              change: response.change,
              message: response.message,
              isAnonymousSale: this.isAnonymous(),
              fulfillment: this.fulfillment(),
              tableId: this.tableId(),
            });
          } else {
            this.processing.set(false);
            console.error('Payment failed:', response.message);
            this.toastService.show({
              variant: 'error',
              title: 'Error',
              description: response.message || 'Error al procesar el pago',
            });
          }
        },
        error: (error: any) => {
          this.processing.set(false);
          console.error('Payment error:', error);
          this.handleStationDepositRejection(error);
          // Multimétodo: ambas vías (`processSaleWithPayment` y `flowPayOrder`)
          // dejan el `errorCode` en superficie; se traduce al copy en español.
          const surfaceCode: string | undefined =
            (error as { errorCode?: string })?.errorCode ??
            extractApiError(error).code;
          const multiTenderCopy = surfaceCode
            ? MULTI_TENDER_ERROR_COPY[surfaceCode]
            : undefined;
          this.toastService.show({
            variant: 'error',
            title: 'Error',
            // QUI-559: read the backend reason, not the transport description.
            // A legitimate stock block used to read "Http failure response …
            // 409 Conflict", which tells the cashier nothing actionable.
            description:
              multiTenderCopy ??
              extractApiError(error).message ??
              'Error de conexión al procesar el pago',
          });
        },
      });
  }

  /**
   * La respuesta llegó con la pantalla ya cerrada: nadie abre la confirmación,
   * que es la que imprime, y el ticket sale desde aquí. `posSale`: se cobró como venta
   * del POS, que factura al cobrar aunque lleve domicilio.
   */
  private printAfterLeaving(orderId: number, response: PosSalePaymentResponse, posSale: boolean): void {
    if (!this.destroyRef.destroyed || response.success === false) return;
    const paymentId = response.payment?.id;
    if (response.nextAction && response.nextAction.type !== 'none') {
      if (typeof paymentId === 'number') this.saleTicket.trackPending(orderId, paymentId);
      return;
    }
    void this.saleTicket.afterCharge(orderId, { invoicesNow: posSale });
    if (response.awaiting_transfer || response.order?.awaiting_transfer) this.saleTicket.trackTransfer(orderId, response);
  }

  /**
   * Desglose por método para el tiquete local. Prefiere `response.payments`
   * (contrato del backend: misma forma que `payment`, solo presente si se
   * usó `payments[]`); si no viene (p. ej. `flow/pay`, que no lo devuelve),
   * lo reconstruye desde los tramos del submit con las etiquetas del
   * catálogo. `undefined` en cobro escalar: el tiquete imprime lo de hoy.
   */
  private resolveTicketPayments(
    response: PosSalePaymentResponse,
    submit: PaymentSubmit,
  ): Array<{ amount: number; payment_method: string }> | undefined {
    const echoed = (
      response as {
        payments?: Array<{ amount?: unknown; payment_method?: unknown }>;
      }
    ).payments;
    if (Array.isArray(echoed) && echoed.length > 0) {
      return echoed.map((p) => ({
        amount: Number(p.amount) || 0,
        payment_method: String(p.payment_method ?? 'Pago'),
      }));
    }
    const legs = submit.legs;
    if (!legs || legs.length < 2) return undefined;
    const catalog = this.paymentMethods();
    return legs.map((leg) => ({
      amount: Number(leg.amount) || 0,
      payment_method:
        leg.method?.label ??
        catalog.find((m) => Number(m.id) === leg.storePaymentMethodId)
          ?.displayName ??
        catalog.find((m) => Number(m.id) === leg.storePaymentMethodId)?.name ??
        leg.methodType,
    }));
  }

  private runCreditSale(terms: CreditTerms | null, submit: PaymentSubmit): void {
    if (!this.cartState() || !this.cartState()!.customer) {
      this.toastService.info('Seleccione un cliente para continuar');
      return;
    }
    if (!terms) return; // collector gates this; defensive.

    let register_id = localStorage.getItem('pos_register_id');
    if (
      !register_id &&
      (!this.cashRegisterEnabled() || this.autoCreateDefaultRegister())
    ) {
      register_id = 'DEFAULT-POS';
      localStorage.setItem('pos_register_id', register_id);
    }

    if (!register_id) {
      this.recoverMissingRegister(() => this.runCreditSale(terms, submit));
      return;
    }

    if (!this.isWithinBusinessHours()) {
      const dayNames = [
        'Domingo',
        'Lunes',
        'Martes',
        'Miércoles',
        'Jueves',
        'Viernes',
        'Sábado',
      ];
      const today = dayNames[new Date().getDay()];
      this.toastService.show({
        variant: 'error',
        title: 'Fuera del horario de atención',
        description: `El POS está cerrado. Hoy ${today} no se permite realizar ventas fuera del horario configurado.`,
      });
      return;
    }

    // QUI-1193: the station deposit is collected last, after the customer, register and
    // business-hours checks; the modal resumes this credit sale through onCollectorSubmit.
    if (this.gateStationDeposit(submit)) return;

    this.processing.set(true);
    // Se mira antes de cobrar: al responder, el carrito ya puede haber cambiado.
    const isSavedOrder = isAdoptedOrEditedOrder(this.editingOrderId(), this.cartState()!.linkedOrderId);

    // QUI-1159 — libre y cuotas viajan por el mismo endpoint con su
    // `credit_type`: el abono inicial (y la cuenta de destino si fue
    // transferencia) se registra en ambos. Antes «Libre» iba sin términos y
    // el abono se perdía.
    const request$ = this.paymentService.processCreditSaleWithTerms(
      withStationDeposits(this.cartState()!, this.stationDeposits),
      {
        num_installments: terms.numInstallments,
        frequency: terms.frequency,
        first_installment_date: terms.firstInstallmentDate,
        interest_rate: terms.interestRate,
        interest_type: terms.interestType,
        initial_payment: terms.initialPayment,
        initial_payment_method_id: terms.initialPaymentMethodId,
        initial_payment_bank_account_id: terms.initialPaymentBankAccountId,
        initial_payment_reference: terms.initialPaymentReference,
      },
      'current_user',
      terms.type,
    );

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        this.processing.set(false);
        if (response.success) {
          this.announceStationDeposits();
          this.paymentCompleted.emit({
            success: true,
            order: response.order,
            message: response.message,
            isCreditSale: true,
            isSavedOrder,
            fulfillment: this.fulfillment(),
            tableId: this.tableId(),
          });
        } else {
          this.toastService.show({
            variant: 'error',
            title: 'Error',
            description:
              response.message || 'Error al procesar la venta a crédito',
          });
        }
      },
      error: (error) => {
        this.processing.set(false);
        this.handleStationDepositRejection(error);
        this.toastService.show({
          variant: 'error',
          title: 'Error',
          // QUI-559: same contract as the cash path — surface the backend reason.
          description:
            extractApiError(error).message ??
            'Error al procesar la venta a crédito',
        });
      },
    });
  }

  // ─── Wompi POST-submit polling ─────────────────────────────────────────
  resetWompiState(): void {
    this.submittedWompiSubMethod.set(null);
    this.wompiAwaitingPayment.set(false);
    this.wompiAwaitingMessage.set('');
    this.wompiPollingSubscription?.unsubscribe();
    this.wompiPollingSubscription = null;
    this.wompiPaymentId = null;
    this.stopWompiConfirmPolling();
    this.wompiPaymentDbId = null;
    this.wompiPollingState.set({ active: false, attempts: 0, maxAttempts: 60 });
  }

  handleWompiNextAction(response: any): void {
    const nextAction = response?.nextAction || response?.data?.nextAction;
    if (!nextAction) return;

    this.wompiSaleTotals = savedSaleTotals(response?.order);
    this.wompiOrderId = response?.order?.id ?? response?.data?.order?.id ?? null;
    this.wompiPaymentId =
      response?.payment?.transaction_id ||
      response?.transactionId ||
      response?.data?.payment?.transaction_id ||
      response?.data?.transactionId;

    const dbId = response?.payment?.id ?? response?.data?.payment?.id ?? null;
    this.wompiPaymentDbId = typeof dbId === 'number' ? dbId : null;

    // Si se cierra la ventana o se agota la espera, el ticket sale al aprobarse.
    if (this.wompiOrderId && this.wompiPaymentDbId && nextAction.type !== 'none') {
      this.saleTicket.trackPending(this.wompiOrderId, this.wompiPaymentDbId);
    }

    switch (nextAction.type) {
      case 'redirect':
        if (nextAction.url) {
          const popup = window.open(nextAction.url, '_blank');
          if (!popup) {
            this.wompiAwaitingMessage.set(
              'No se pudo abrir la ventana del banco. Por favor habilita las ventanas emergentes e intenta de nuevo.',
            );
            this.wompiAwaitingPayment.set(true);
            return;
          }
        }
        this.wompiAwaitingPayment.set(true);
        this.wompiAwaitingMessage.set(
          'Se abrió la página del banco. Completa el pago y regresa aquí.',
        );
        this.startWompiPolling();
        break;
      case 'await':
        this.wompiAwaitingPayment.set(true);
        this.wompiAwaitingMessage.set(
          this.submittedWompiSubMethod() === WompiSubMethod.NEQUI
            ? 'Esperando confirmación en la app de Nequi...'
            : 'Esperando confirmación del pago...',
        );
        this.startWompiPolling();
        break;
      case '3ds':
        if (nextAction.url) {
          const popup3ds = window.open(nextAction.url, '_blank');
          if (!popup3ds) {
            this.wompiAwaitingMessage.set(
              'No se pudo abrir la ventana del banco. Por favor habilita las ventanas emergentes e intenta de nuevo.',
            );
            this.wompiAwaitingPayment.set(true);
            return;
          }
        }
        this.wompiAwaitingPayment.set(true);
        this.wompiAwaitingMessage.set(
          'Completa la verificación 3D Secure en la ventana abierta.',
        );
        this.startWompiPolling();
        break;
      case 'none':
        break;
    }
  }

  startWompiPolling(): void {
    if (!this.wompiPaymentDbId) {
      if (this.wompiPaymentId) {
        this.legacyStartWompiPolling();
      }
      return;
    }

    this.stopWompiConfirmPolling();
    this.wompiPollingState.set({ active: true, attempts: 0, maxAttempts: 60 });

    void this.runWompiConfirmPoll();

    this.wompiConfirmIntervalId = setInterval(() => {
      const current = this.wompiPollingState();
      if (!current.active) {
        this.stopWompiConfirmPolling();
        return;
      }
      if (current.attempts >= current.maxAttempts) {
        this.stopWompiConfirmPolling();
        this.toastService.show({
          variant: 'warning',
          title: 'Pago aún pendiente',
          description:
            'No recibimos confirmación del pago. Verifica manualmente o cancela la espera.',
        });
        return;
      }
      void this.runWompiConfirmPoll();
    }, 5000);
  }

  private async runWompiConfirmPoll(): Promise<void> {
    if (!this.wompiPaymentDbId) return;
    try {
      const result = await firstValueFrom(
        this.paymentService.confirmWompiPayment(this.wompiPaymentDbId),
      );

      this.wompiPollingState.update((s) => ({ ...s, attempts: s.attempts + 1 }));

      const state = result?.state;
      if (state === 'succeeded' || state === 'captured') {
        this.stopWompiConfirmPolling();
        this.onWompiPaymentConfirmed(result);
      } else if (
        state === 'failed' ||
        state === 'cancelled' ||
        state === 'refunded'
      ) {
        this.stopWompiConfirmPolling();
        this.onWompiPaymentFailed(result);
      }
    } catch (err) {
      this.wompiPollingState.update((s) => ({ ...s, attempts: s.attempts + 1 }));
      console.warn('Wompi confirm poll error', err);
    }
  }

  async manualVerifyPayment(): Promise<void> {
    if (!this.wompiPaymentDbId) {
      this.toastService.show({
        variant: 'warning',
        title: 'Sin información de pago',
        description: 'No hay un pago Wompi en curso para verificar.',
      });
      return;
    }
    try {
      const result = await firstValueFrom(
        this.paymentService.confirmWompiPayment(this.wompiPaymentDbId),
      );
      const state = result?.state;
      if (state === 'succeeded' || state === 'captured') {
        this.stopWompiConfirmPolling();
        this.onWompiPaymentConfirmed(result);
      } else if (
        state === 'failed' ||
        state === 'cancelled' ||
        state === 'refunded'
      ) {
        this.stopWompiConfirmPolling();
        this.onWompiPaymentFailed(result);
      } else {
        this.toastService.show({
          variant: 'info',
          title: 'Pago aún pendiente',
          description:
            result?.message ??
            'Wompi todavía no reporta confirmación. Intenta de nuevo en unos segundos.',
        });
      }
    } catch (err: any) {
      console.warn('Manual Wompi verify failed', err);
      this.toastService.show({
        variant: 'error',
        title: 'Error de verificación',
        description: 'No se pudo verificar el estado del pago.',
      });
    }
  }

  private onWompiPaymentConfirmed(result: {
    transactionId?: string | null;
  }): void {
    this.wompiAwaitingPayment.set(false);
    this.wompiAwaitingMessage.set('');
    this.processing.set(false);
    // La confirmación que abre este evento no trae la orden: no imprime.
    void this.saleTicket.afterCharge(this.wompiOrderId);
    this.paymentCompleted.emit({
      success: true,
      message: 'Pago con Wompi procesado correctamente',
      transactionId: result?.transactionId,
      saleTotals: this.wompiSaleTotals,
      isAnonymousSale: this.isAnonymous(),
      fulfillment: this.fulfillment(),
      tableId: this.tableId(),
    });
  }

  private onWompiPaymentFailed(result: { state: string; message?: string }): void {
    this.wompiAwaitingPayment.set(false);
    this.wompiAwaitingMessage.set(result?.message || 'El pago fue rechazado.');
    this.processing.set(false);
    this.toastService.show({
      variant: 'error',
      title: 'Pago rechazado',
      description: result?.message || `El pago fue ${result?.state}.`,
    });
  }

  private stopWompiConfirmPolling(): void {
    if (this.wompiConfirmIntervalId !== null) {
      clearInterval(this.wompiConfirmIntervalId);
      this.wompiConfirmIntervalId = null;
    }
    this.wompiPollingState.update((s) => ({ ...s, active: false }));
  }

  private legacyStartWompiPolling(): void {
    if (!this.wompiPaymentId) return;
    this.wompiPollingSubscription?.unsubscribe();
    this.wompiPollingSubscription = this.wompiService
      .pollPaymentStatus(this.wompiPaymentId)
      .subscribe({
        next: (update: WompiPaymentStatusUpdate) => {
          if (update.status === 'succeeded') {
            this.onWompiPaymentConfirmed({ transactionId: update.transactionId });
          } else if (
            update.status === 'failed' ||
            update.status === 'cancelled'
          ) {
            this.onWompiPaymentFailed({
              state: update.status,
              message: update.message,
            });
          }
        },
        error: () => {
          this.wompiAwaitingPayment.set(false);
          this.wompiAwaitingMessage.set('');
          this.processing.set(false);
          this.toastService.show({
            variant: 'error',
            title: 'Error de verificación',
            description:
              'No se pudo verificar el estado del pago. Intenta de nuevo.',
          });
        },
      });
  }

  cancelWompiAwait(): void {
    this.wompiPollingSubscription?.unsubscribe();
    this.wompiPollingSubscription = null;
    this.stopWompiConfirmPolling();
    this.wompiAwaitingPayment.set(false);
    this.wompiAwaitingMessage.set('');
    this.processing.set(false);
  }
}
