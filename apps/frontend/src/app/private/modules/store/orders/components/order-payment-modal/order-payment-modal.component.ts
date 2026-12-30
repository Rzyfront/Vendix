import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  PaymentCollectorComponent,
  type PaymentSubmit,
} from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes';
import {
  fromStorePaymentMethod,
  PaymentMethodType,
  type PaymentMethod,
} from '../../../../../../shared/models/payment-method.model';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Order } from '../../interfaces/order.interface';
import { ServiceStationsService, type SessionCharge } from '../../../reservations/components/service-stations/service-stations.service';
import { heldDepositApplicable, sessionPaidLines } from '../../../reservations/components/service-stations/session-page/utils/session-pre-bill.util';
import { OrderCouponSectionComponent } from '../order-coupon-section/order-coupon-section.component';
import {
  forgivenByRoute,
  paidTowardSale,
  routeUndeliveredAmount,
  sumPendingOnlineAbonos,
} from '../../utils/order-settlement.util';
import { ReportedPaymentsNoteComponent } from '../../../reported-payments/components/reported-payments-note.component';
import { presetsOf, reportsOfOrder } from '../../../reported-payments/reported-payments.model';
import { PosWalletService } from '../../../pos/services/pos-wallet.service';
import { StorePaymentMethod } from '../../../settings/payments/interfaces/payment-methods.interface';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { isOnscreenKeypadEnabled } from '../../../../../../core/utils/onscreen-keypad.util';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';

/**
 * Contrato congelado con el backend (plan pos-draft-without-cash-session,
 * paso 4): HTTP 409 cuando un cobro exige caja abierta y el usuario no
 * tiene sesión (`require_session_for_sales` activo).
 */
/** Método + cuenta del pago online manual pendiente que se va a registrar. */
export interface OrderPendingPaymentPreset {
  store_payment_method_id: number | null;
  bank_account_id: number | null;
}

const CASH_SESSION_REQUIRED_CODE = 'CASH_SESSION_REQUIRED_001';
const CASH_SESSION_REQUIRED_MESSAGE = 'Abre tu caja para registrar pagos.';

/** One line of what was already paid, shown read-only in the modal (QUI-1169). */
export interface OrderPaymentPaidLine {
  label: string;
  method?: string | null;
  amount: number;
}

/**
 * Order payment / abono modal around the shared payment collector.
 *
 * The shared collector owns the payment-method grid, cash keypad, amount
 * override and installment selector. This wrapper validates a credit abono
 * against the current order balance before forwarding PaymentSubmit. The parent
 * `order-details-page` maps that submit to `PayOrderDto` and calls the SAME flow
 * endpoints as before: `flow/pay` for a regular order, `flow/credit-payment` for a
 * credit abono (routing stays keyed on `isCreditOrder`, exactly as today).
 *
 * The public open/close contract (`isOpen` / `isOpenChange` / `closed`) and the
 * `paymentSubmitted` output NAME are intentionally unchanged so the page keeps
 * working; only the emitted type widened from `PayOrderDto` to `PaymentSubmit`.
 *
 * NOTE on credit: the collector's `credito` mode (installment-plan creation via
 * `CreditTerms`) is intentionally NOT enabled here — the order-flow backend has
 * no plan-creation endpoint (`flow/credit-payment` accepts the abono `PayOrderDto`,
 * not plan terms). Enabling it would ship an unmappable tab.
 *
 * QUI-1287: a credit abono can combine every method, including Wallet and Wompi
 * (`flow/credit-payment` settles them). `flow/pay` cannot, so they stay off for
 * a regular order.
 */
@Component({
  selector: 'app-order-payment-modal',
  standalone: true,
  imports: [
    NgTemplateOutlet,
    ModalComponent,
    PaymentCollectorComponent,
    ButtonComponent,
    IconComponent,
    CurrencyPipe,
    OrderCouponSectionComponent,
    ReportedPaymentsNoteComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './order-payment-modal.component.html',
  styleUrls: [
    './order-payment-modal.component.css',
    '../../../../../../shared/components/payment-collector/payment-actions.scss',
  ],
})
export class OrderPaymentModalComponent {
  // ── Signal Inputs ───────────────────────────────────────────
  readonly isOpen = input<boolean>(false);
  readonly order = input<Order | null>(null);
  readonly paymentMethods = input<StorePaymentMethod[]>([]);
  readonly isCreditOrder = input<boolean>(false);
  /**
   * Fase 2 (paso 8): cobro manual pendiente (pago `pending` de confirmación
   * manual o saldo parcial). Habilita monto editable ≤ saldo, preselecciona el
   * método del pago pendiente (o efectivo) y muestra el saldo restante. Nunca
   * coincide con crédito.
   */
  readonly manualPaymentPending = input<boolean>(false);
  /**
   * Pago online manual `pending` que se registra (p.ej. transferencia con
   * comprobante): el modal preselecciona ESE método y la cuenta bancaria a la
   * que el cliente transfirió, en vez de efectivo. El backend confirma esa
   * misma fila en sitio. `null` → efectivo preseleccionado (contra entrega o
   * saldo parcial sin pago pendiente).
   */
  readonly pendingPayment = input<OrderPendingPaymentPreset | null>(null);
  /**
   * QUI-1312 — método que el cliente acordó en el chat del que nació la orden:
   * llega elegido (el cajero lo cambia si quiere). `null` = como siempre.
   */
  readonly agreedMethodId = input<number | null>(null);
  readonly remainingBalance = input<number>(0);
  /**
   * QUI-1169: what the customer already paid (anticipo, abonos) with its method,
   * shown above the collector so the cashier sees why only the balance is charged.
   * Display only: the charged amount still comes from the order balance.
   */
  readonly paidLines = input<OrderPaymentPaidLine[]>([]);
  /**
   * QUI-1169 r2: anticipo still held that the backend applies to this order when the payment is
   * confirmed; the modal charges the order balance minus it. `null` (default) = the modal looks it
   * up itself when the order belongs to a station session (Orders, POS); a number = given by the
   * host (station session page). Orders without a session are unaffected.
   */
  readonly heldDeposit = input<number | null>(null);
  readonly installments = input<any[]>([]);
  readonly creditType = input<string>('');
  readonly preSelectedInstallment = input<any>(null);
  readonly isProcessing = input<boolean>(false);
  /**
   * Último error del cobro, fijado por la página en el `error` del
   * `flow/pay` / `flow/credit-payment`. La página NO cierra el modal ante
   * un fallo, así el cajero lee el motivo sin perder el cobro.
   */
  readonly paymentError = input<unknown>(null);
  readonly canEditCoupon = input<boolean>(false);
  readonly isApplyingCoupon = input<boolean>(false);
  /** La renta de una estación se cobra sin propina: su pantalla la apaga aquí. */
  readonly allowTip = input<boolean>(true);
  readonly couponError = input<string | null>(null);

  // ── Signal Outputs ──────────────────────────────────────────
  readonly isOpenChange = output<boolean>();
  readonly closed = output<void>();
  /** Normalized submit forwarded up; the page maps it to `PayOrderDto`. */
  readonly paymentSubmitted = output<PaymentSubmit>();
  readonly applyCoupon = output<string>();
  readonly removeCoupon = output<void>();

  private readonly collector = viewChild<PaymentCollectorComponent>('collector');

  private readonly settingsFacade = inject(StoreSettingsFacade);
  /** Resolved only for session orders, so hosts and specs without HTTP keep working as before. */
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  /** QUI-1169 r2: charge summary of the order's station session, loaded when `heldDeposit` is not given. */
  private readonly sessionCharge = signal<{ orderId: number; charge: SessionCharge | null } | null>(null);
  private sessionChargeKey: string | null = null;
  /** QUI-1169 r3: state of the session anticipo read; confirming waits for it and never charges blind. */
  /** r4: 'forbidden' = the role cannot read the session (403); the charge goes on without the discount. */
  readonly sessionChargeStatus = signal<'idle' | 'loading' | 'error' | 'forbidden'>('idle');
  readonly depositLookupBlocks = computed<boolean>(() => {
    const status = this.sessionChargeStatus();
    return status === 'loading' || status === 'error';
  });
  /** Política de propina configurada (el `allowTip` del template es el techo). */
  protected readonly tipPolicy = this.settingsFacade.tipPolicy;
  /** «Teclado táctil» de la tienda: la misma regla en todos los cobros. */
  protected readonly showOnscreenKeypad = computed(() =>
    isOnscreenKeypadEnabled(this.settingsFacade.pos()),
  );
  /** Base bruta de productos (la misma del backend): subtotal + IVA de la orden. */
  protected readonly tipBase = computed<number>(() => {
    const order = this.order();
    return Number(order?.subtotal_amount ?? 0) + Number(order?.tax_amount ?? 0);
  });
  /**
   * QUI-1362 — propina que el total ya trae (p. ej. de un cobro anulado): el
   * servidor la reemplaza por la nueva, así que el total en pantalla también.
   * Con abonos vigentes la propina puede estar pagada y no se toca, salvo en una
   * cuenta `draft`: ahí ningún cobro con propina quedó vigente.
   */
  protected readonly replaceableTip = computed<number>(() =>
    this.isCreditOrder() ||
    (this.manualPaymentPending() && this.order()?.state !== 'draft')
      ? 0
      : Number(this.order()?.tip_amount ?? 0) || 0,
  );

  /** Cada apertura empieza de cero: el modal puede quedar montado entre cobros. */
  protected readonly openings = signal(0);

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => this.openings.update((n) => n + 1));
    });

    // QUI-1169 r2: Orders/POS do not know the session anticipo; read it from the session once per opening.
    effect(() => {
      const order = this.order();
      const sessionId = order?.service_session_id ?? order?.service_session?.id ?? null;
      if (!this.isOpen() || this.heldDeposit() != null || !order?.id || !sessionId) {
        if (!this.isOpen() && this.sessionChargeKey) {
          this.sessionChargeKey = null;
          untracked(() => {
            this.sessionCharge.set(null);
            this.sessionChargeStatus.set('idle');
          });
        }
        return;
      }
      const key = `${order.id}:${sessionId}`;
      if (this.sessionChargeKey === key) return;
      this.sessionChargeKey = key;
      const orderId = Number(order.id);
      untracked(() => this.sessionChargeStatus.set('loading'));
      untracked(() =>
        this.injector
          .get(ServiceStationsService)
          .getSession(Number(sessionId))
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (session: { order_id?: number | null; settled_at?: string | null; charge?: SessionCharge | null } | null) => {
              const owns = !!session && Number(session.order_id) === orderId && !session.settled_at;
              this.sessionCharge.set(owns ? { orderId, charge: session?.charge ?? null } : null);
              this.sessionChargeStatus.set('idle');
            },
            error: (failure: { status?: number } | null) => {
              this.sessionCharge.set(null);
              // QUI-1169 r4: a role without access to the session must still be able to charge; the
              // backend previews the anticipo and rejects a charge that does not match the balance.
              this.sessionChargeStatus.set(failure?.status === 403 ? 'forbidden' : 'error');
            },
          }),
      );
    });
  }

  // ── Derived ─────────────────────────────────────────────────
  /**
   * El cobro abre con un método elegido: el del pago online pendiente (con su
   * cuenta bancaria) o el que el cliente acordó en el chat. `null` → el de
   * siempre (efectivo), que resuelve el collector.
   */
  readonly preferredMethod = computed<{ id: string; bankAccountId?: number | null } | null>(() => {
    const available = (id: number | null | undefined) =>
      id != null && this.collectorMethods().some((m) => m.id === String(id));
    const preset = this.pendingPayment();
    if (preset && available(preset.store_payment_method_id)) {
      return {
        id: String(preset.store_payment_method_id),
        bankAccountId: preset.bank_account_id ?? null,
      };
    }
    const agreed = this.isCreditOrder() ? null : this.agreedMethodId();
    return available(agreed) ? { id: String(agreed) } : null;
  });

  /** QUI-1519 — pagos que avisó un mesero o el cliente: el cobro abre con ellos puestos. */
  readonly reports = computed(() => (this.isCreditOrder() ? [] : reportsOfOrder(this.order()?.payments)));
  protected readonly presetLegs = computed(() => presetsOf(this.reports()));

  /**
   * Suggested charge: the full order total for a regular order, the remaining
   * balance for a credit abono (the collector still lets the operator override it
   * when `allowAmountOverride` is on). Fase 2 (paso 8): the manual lane also
   * caps the persisted balance at the live total minus settled payments, falling
   * back to that live balance when the persisted one has not been computed yet.
   */
  /**
   * QUI-1169 r2: held anticipo that pays this order on confirm (0 without a session anticipo).
   * Given by the host, or read from the order's station session. r4: also on a credit abono, where
   * the backend applies it before the abono, so the abono is capped by the balance net of it.
   */
  readonly effectiveHeldDeposit = computed<number>(() => {
    const given = this.heldDeposit();
    if (given != null) return Math.max(0, Number(given) || 0);
    const loaded = this.sessionCharge();
    const order = this.order();
    if (!loaded || !order || loaded.orderId !== Number(order.id)) return 0;
    const live = this.isCreditOrder()
      ? this.remainingBalance()
      : (Number(order.grand_total) || 0) - paidTowardSale(order);
    return heldDepositApplicable(loaded.charge, live);
  });

  /** QUI-1169 r4: credit balance the abono can cover, net of the held anticipo (equals `remainingBalance` without one). */
  readonly creditBalance = computed<number>(() => {
    const reserved = this.isCreditOrder()
      ? this.effectiveHeldDeposit() + this.pendingOnlineAbono()
      : 0;
    return reserved > 0
      ? Math.max(0, Math.round((this.remainingBalance() - reserved) * 100) / 100)
      : this.remainingBalance();
  });

  /** QUI-1287: online abonos awaiting confirmation; their amount cannot be charged again. */
  readonly pendingOnlineAbono = computed<number>(() =>
    this.isCreditOrder() ? sumPendingOnlineAbonos(this.order()?.payments) : 0,
  );

  /** QUI-1287: Wallet needs the customer of the credit sale. */
  readonly abonoCustomer = computed<{ id: number } | null>(() => {
    const id = Number(this.order()?.customer_id);
    return this.isCreditOrder() && Number.isFinite(id) && id > 0 ? { id } : null;
  });
  readonly walletInfo = signal<{ balance: number } | null>(null);

  onWalletLookup(event: { id: number | string }): void {
    this.walletInfo.set(null);
    this.injector
      .get(PosWalletService)
      .getCustomerWallet(Number(event.id))
      .pipe(takeUntilDestroyed(this.destroyRef))
      // Sin Wallet el saldo es 0: el cobrador explica que no alcanza.
      .subscribe((wallet) => this.walletInfo.set({ balance: wallet?.available ?? 0 }));
  }

  /** What was already paid: the host lines, or the session lines (with the anticipo) read here. */
  readonly effectivePaidLines = computed<OrderPaymentPaidLine[]>(() => {
    const given = this.paidLines();
    if (given.length || this.heldDeposit() != null) return given;
    const held = this.effectiveHeldDeposit();
    const loaded = this.sessionCharge();
    return held > 0 && loaded ? sessionPaidLines(loaded.charge, loaded.orderId, held) : given;
  });

  /** Saldo vivo del registro manual: total − lo ya pagado − lo no entregado − anticipo. */
  private readonly manualLiveBalance = computed<number>(() => {
    const order = this.order();
    const total = (Number(order?.grand_total) || 0) - routeUndeliveredAmount(order?.payments);
    // QUI-576 / M1 — la retención del cliente también salda la orden.
    const owed = total - paidTowardSale(order) - this.effectiveHeldDeposit();
    return Math.max(0, Math.round(owed * 100) / 100);
  });

  /**
   * «Registrar Pago»: propina anterior que el saldo ya trae. El servidor guarda
   * UNA propina por orden y la nueva reemplaza a la anterior, así que viaja la
   * suma: si no, el total bajaría y lo cobrado no cuadraría con el saldo.
   */
  private readonly carriedTip = computed<number>(() => {
    const order = this.order();
    if (!this.manualPaymentPending() || this.isCreditOrder() || order?.state === 'draft') return 0;
    // Un saldo guardado antes de la propina no la incluye.
    const notInBalance = this.manualLiveBalance() - this.chargeAmount();
    return Math.max(0, Math.round(((Number(order?.tip_amount) || 0) - notInBalance) * 100) / 100);
  });

  readonly chargeAmount = computed<number>(() => {
    if (this.isCreditOrder()) {
      return this.creditBalance();
    }
    const order = this.order();
    // QUI-1376: lo que una ruta no entregó ya salió del pago pendiente.
    const undelivered = routeUndeliveredAmount(order?.payments);
    const saleTotal = Number(order?.grand_total) || 0;
    const grandTotal = saleTotal - undelivered;
    const held = this.effectiveHeldDeposit();
    if (this.manualPaymentPending()) {
      const liveBalance = this.manualLiveBalance();
      return this.remainingBalance() > 0
        ? Math.min(this.remainingBalance(), liveBalance)
        : liveBalance;
    }
    // QUI-1169 r2: the held anticipo is applied on confirm, so only the rest is charged.
    // QUI-1360: with money still in force (another charge was voided) only the rest is
    // charged. The balance also knows what was given back before delivery.
    const settled = paidTowardSale(order);
    // Lo no entregado con datáfono también viene en `written_off_amount`: se resta una vez.
    const forgiven = Math.max(
      forgivenByRoute(order, saleTotal - settled, this.remainingBalance()),
      undelivered,
    );
    const owed =
      forgiven > 0
        ? Math.max(0, saleTotal - settled - forgiven)
        : settled > 0 && this.remainingBalance() > 0
          ? Math.min(grandTotal, Math.max(this.remainingBalance(), grandTotal - settled))
          : grandTotal;
    return held > 0 ? Math.max(0, Math.round((owed - held) * 100) / 100) : Math.round(owed * 100) / 100;
  });

  /** QUI-1169 r2: the anticipo pays the whole account; nothing to charge here (settle it instead). */
  readonly depositCoversAll = computed<boolean>(
    () => this.effectiveHeldDeposit() > 0 && this.chargeAmount() <= 0,
  );

  /** Only feed a remaining balance to the collector for credit abonos. */
  readonly collectorRemaining = computed<number | undefined>(() => {
    if (this.isCreditOrder()) return this.creditBalance();
    // Fase 2 (paso 8): el cobro manual también parte del saldo (con fallback
    // a `chargeAmount`, nunca 0 por un balance aún sin computar).
    if (this.manualPaymentPending()) return this.chargeAmount();
    return undefined;
  });

  readonly modalSubtitle = computed<string>(() => {
    const num = this.order()?.order_number;
    return num ? 'Orden #' + num : '';
  });

  readonly submitLabel = computed<string>(() =>
    // Fase 2 (paso 8): el cobro manual REGISTRA (monto + método), no confirma.
    this.isCreditOrder()
      ? 'Registrar Abono'
      : this.depositCoversAll()
        ? 'Sin saldo por cobrar'
        : this.manualPaymentPending()
          ? 'Registrar Pago'
          : 'Cobrar',
  );

  readonly modalTitle = computed<string>(() =>
    this.isCreditOrder() ? 'Registrar Abono' : 'Procesar Pago',
  );

  /** Adapt the store payment-method rows to the collector's canonical shape. */
  readonly collectorMethods = computed<PaymentMethod[]>(() => {
    const methods = (this.paymentMethods() ?? []).map((m) => fromStorePaymentMethod(m));
    if (this.isCreditOrder() || this.canLeaveOnDelivery()) return methods;
    return methods.filter(
      (m) =>
        m.processingMode !== 'ON_DELIVERY' &&
        m.type !== PaymentMethodType.CASH_ON_DELIVERY,
    );
  });

  /**
   * «Contra entrega» solo se ofrece donde el servidor la acepta: un domicilio
   * sin despachar que no tenga ya un pago por confirmar (`payOrder`).
   */
  private readonly canLeaveOnDelivery = computed<boolean>(() => {
    const order = this.order();
    return (
      order?.delivery_type === 'home_delivery' &&
      ['draft', 'created'].includes(order.state) &&
      order.payment_form !== '2' &&
      !(order.service_session_id ?? order.service_session?.id) &&
      !(order.payments ?? []).some((payment) => payment.state === 'pending')
    );
  });

  /**
   * Mensaje inline solo cuando el cobro fue rechazado por falta de caja
   * (`CASH_SESSION_REQUIRED_001`, leído vía `parseApiError`). Cualquier
   * otro error sigue por el toast de la página (retorna `null`).
   * Tolera el wrapper `buildApiError` (`errorCode` + crudo en `cause`)
   * igual que el handler de `order-details-page`.
   */
  readonly cashGateMessage = computed<string | null>(() => {
    const error = this.paymentError();
    if (!error) return null;
    const wrapped = error as { errorCode?: unknown; cause?: unknown } | null;
    const directCode =
      typeof wrapped?.errorCode === 'string' ? wrapped.errorCode : null;
    const code =
      directCode ?? parseApiError(wrapped?.cause ?? error).errorCode;
    return code === CASH_SESSION_REQUIRED_CODE
      ? CASH_SESSION_REQUIRED_MESSAGE
      : null;
  });

  /** Compare at money precision; cash received can exceed this and return
   * change, but the abono itself must not exceed the debt. */
  creditAmountExceedsBalance(amount: number): boolean {
    return this.isCreditOrder() &&
      Math.round(Number(amount) * 100) > Math.round(this.creditBalance() * 100);
  }

  /**
   * Fase 2 (paso 8): el cobro manual tampoco supera el saldo (`amount` ≤
   * saldo; el vuelto sale de `amount_received`, no del monto). Misma
   * precisión monetaria que el tope del abono.
   */
  manualAmountExceedsBalance(amount: number): boolean {
    return !this.isCreditOrder() &&
      this.manualPaymentPending() &&
      Math.round(Number(amount) * 100) > Math.round(this.chargeAmount() * 100);
  }

  /** Saldo que queda pendiente después de cobrar `amount` (≥ 0). */
  manualRemainingAfter(amount: number): number {
    return Math.max(0, Math.round((this.chargeAmount() - Number(amount || 0)) * 100) / 100);
  }

  /**
   * El cobrador manda `amount` sin la propina con un método y con ella con
   * varios. Aquí se separa la parte de la cuenta, que es la que se compara con
   * el saldo, de lo que la propina le suma (o le quita, si reemplaza a otra).
   */
  private accountPart(submit: PaymentSubmit): number {
    const tip =
      (submit.tip ?? 0) > 0
        ? Number(submit.tip) - this.replaceableTip()
        : submit.removesPriorTip
          ? -this.replaceableTip()
          : 0;
    const account = (submit.legs?.length ?? 0) >= 2 ? submit.amount - tip : submit.amount;
    return Math.round(account * 100) / 100;
  }

  /**
   * «Registrar Pago»: el servidor cobra exactamente `amount`, así que lleva la
   * cuenta más la propina. Una cuenta `draft` se cobra siempre completa e ignora
   * `amount`: ahí no se toca.
   */
  private withTipInAmount(submit: PaymentSubmit, account: number): PaymentSubmit {
    const tip = Number(submit.tip ?? 0);
    if (!this.manualPaymentPending() || this.isCreditOrder() || this.order()?.state === 'draft' || !(tip > 0)) {
      return submit;
    }
    const out: PaymentSubmit = { ...submit, amount: Math.round((account + tip) * 100) / 100 };
    const carried = this.carriedTip();
    if (carried > 0) {
      out.tip = Math.round((carried + tip) * 100) / 100;
      out.tipType = 'fixed';
      out.tipValue = out.tip;
    }
    return out;
  }

  submitPayment(submit: PaymentSubmit): void {
    const account = this.accountPart(submit);
    if (
      this.isProcessing() ||
      this.isApplyingCoupon() ||
      (this.isCreditOrder() && this.creditBalance() <= 0) ||
      this.depositLookupBlocks() ||
      this.depositCoversAll() ||
      this.creditAmountExceedsBalance(submit.amount) ||
      this.manualAmountExceedsBalance(account)
    ) return;
    this.paymentSubmitted.emit(this.withTipInAmount(submit, account));
  }

  close(): void {
    this.isOpenChange.emit(false);
  }
}
