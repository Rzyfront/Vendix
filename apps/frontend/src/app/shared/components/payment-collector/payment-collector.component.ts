import { NgTemplateOutlet } from '@angular/common';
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
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormArray, FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { map, startWith } from 'rxjs';

import { IconComponent } from '../icon/icon.component';
import type { IconName } from '../icon/icons.registry';
import {
  computeSuggestedTip,
  isTipPolicyActive,
  type TipPolicy,
} from '../../../core/utils/tip-policy.util';
import { CurrencyInputDirective } from '../../directives/currency-input.directive';
import { CurrencyFormatService, CurrencyPipe } from '../../pipes/currency';
import {
  PaymentMethodType,
  requiresReferenceFor,
  acceptsOptionalReferenceFor,
  resolvePaymentIcon,
  resolveReferenceLabel,
  type PaymentMethod,
} from '../../models/payment-method.model';
import { PaymentMethodsCatalogService } from '../../services/payment-methods-catalog.service';
import { PaymentWompiFieldsComponent } from './payment-wompi-fields.component';
import { PaymentCreditFieldsComponent } from './payment-credit-fields.component';
import { StepsLineComponent, type StepsLineItem } from '../steps-line/steps-line.component';
import { StoreUserSelectComponent } from '../store-user-select/store-user-select.component';
import {
  DEFAULT_CONFIG_BY_CONTEXT,
  type BankAccountSelectOption,
  type CreditTerms,
  type ManualPaymentMethod,
  type PaymentCollectorConfig,
  type PaymentCollectorLayout,
  type PaymentCollectorVariant,
  type PaymentContext,
  type PaymentLeg,
  type PaymentMode,
  type PaymentSubmit,
  type WompiSlice,
} from './payment-collector.model';

/**
 * Sub-bloque del cobro que la validación resalta cuando le falta un dato.
 * `null` = el mensaje se muestra solo en el banner (el faltante no vive en un
 * bloque destacable, p. ej. el saldo de la wallet).
 */
export type PaymentFlashSection = 'method' | 'cash' | 'reference' | 'customer' | 'credit' | 'tip';

/** Resultado de la resolución del primer dato faltante del cobro. */
interface PaymentValidationError {
  section: PaymentFlashSection | null;
  message: string;
  /** Pide el cliente al padre: el collector no puede capturarlo por sí mismo. */
  requestCustomer?: boolean;
}

/**
 * Controles tipados de un tramo multi-tender (5a2). Los montos viajan en
 * FormControls para que la UI de tramos bindee inputs `[currency]`; todo se
 * lee a través de la señal `legs`, nunca desde los controles directamente.
 */
interface MultiLegFormControls {
  storePaymentMethodId: FormControl<number>;
  amount: FormControl<number>;
  amountReceived: FormControl<number | null>;
  reference: FormControl<string>;
  bankAccountId: FormControl<number | null>;
  /**
   * B15(1) — true en cuanto el cajero toca `setLegReceived` a mano. Mientras
   * sea false, `setLegAmount` mantiene `amountReceived` pegado a `amount`
   * (efectivo exacto); en true solo lo SUBE si el recibido manual quedó por
   * debajo del nuevo monto del tramo (nunca lo baja: sería inventar vuelto).
   * Puramente interno — nunca viaja al backend (`toPaymentLeg` no la lee).
   */
  receivedEdited: FormControl<boolean>;
}

/**
 * Fila cruda de valor de un grupo de tramo. Todo-optional porque
 * `FormArray.valueChanges` emite `Partial` (ver TS2345 del watch).
 */
interface MultiLegRowValue {
  storePaymentMethodId?: number | null;
  amount?: number | null;
  amountReceived?: number | null;
  reference?: string | null;
  bankAccountId?: number | null;
  receivedEdited?: boolean | null;
}

/**
 * `app-payment-collector` — HEADLESS, capability-driven charge widget.
 *
 * Renders a payment-method grid plus the details each method needs (cash +
 * keypad, reference, tip, wallet balance, Wompi sub-methods, credit terms) and
 * emits ONE normalized {@link PaymentSubmit}. It carries no modal chrome; wrap
 * it with `app-payment-modal` (or embed it) and drive submit from the parent.
 *
 * Zoneless + signals only. Every concern is an INDEPENDENT signal (never one
 * lumped state object). The Wompi and credit slices are delegated to child
 * components via `model()` two-way bindings.
 */
@Component({
  selector: 'app-payment-collector',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    NgTemplateOutlet,
    IconComponent,
    CurrencyPipe,
    CurrencyInputDirective,
    PaymentWompiFieldsComponent,
    PaymentCreditFieldsComponent,
    StepsLineComponent,
    StoreUserSelectComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payment-collector.component.html',
  styleUrl: './payment-collector.component.scss',
})
export class PaymentCollectorComponent implements OnInit {
  private readonly catalog = inject(PaymentMethodsCatalogService);
  private readonly destroyRef = inject(DestroyRef);
  /**
   * T1 — símbolo de la moneda del tenant (no del locale del browser).
   * Mismo origen que el resto del repo: el CurrencyFormatService
   * resuelve primero la moneda del dominio y luego la de la tienda.
   * El sufijo visible del input de propina lo consume la plantilla
   * via el computed `tipSuffix` (no cableamos `$` aquí).
   */
  private readonly currencyFormat = inject(CurrencyFormatService);
  readonly currencySymbol = this.currencyFormat.currencySymbol;

  // ── Data inputs ────────────────────────────────────────────────────────
  /**
   * Monto a cobrar. Todos los consumidores lo enlazan, pero NO es
   * `input.required`: un padre puede leer los computeds del collector
   * (`effectiveTotal`, `canSubmit`…) desde sus effects, que corren ANTES de que
   * su plantilla asigne este input. Con `required` esa lectura lanzaba NG0950 y
   * el checkout del POS no abría (hotfix release 1209). Antes de enlazarse vale
   * 0 y en el mismo ciclo se recalcula con el monto real.
   */
  readonly amount = input<number>(0);
  readonly remainingBalance = input<number>();
  readonly paymentMethods = input<PaymentMethod[] | null>(null);
  readonly autoLoad = input<boolean>(true);
  readonly isProcessing = input<boolean>(false);
  readonly installments = input<any[]>([]);
  readonly preSelectedInstallment = input<any>(null);
  readonly customer = input<{ id: number | string } | null>(null);
  readonly manualMethods = input<ManualPaymentMethod[]>([]);
  readonly context = input<PaymentContext>('generic');
  readonly currencyDecimals = input<number>();
  readonly walletInfo = input<{ balance: number } | null>(null);
  /** Gross product amount for percentage tips; excludes discounts and shipping. */
  readonly tipBase = input<number | null>(null);
  /**
   * QUI-1362 — propina de un cobro anulado que `amount` todavía incluye. Una
   * propina nueva la reemplaza; sin propina nueva, el total no cambia salvo que
   * el cajero la quite (`setPriorTipRemoved`).
   */
  readonly replaceableTip = input<number>(0);
  /** El cajero quitó la propina que la cuenta ya traía. */
  readonly priorTipRemoved = signal(false);
  /**
   * Política de propinas de la tienda. `null` = comportamiento clásico (el
   * `allowTip` del contexto manda). Con política, `tipsOn` exige además que
   * esté activa (propina manual y/o sugerida).
   */
  readonly tipPolicy = input<TipPolicy | null>(null);
  /**
   * Seed for the initial mode on reset. Honored only when the resolved config
   * has `allowCredit` (a 'credito' seed on a credit-less config falls back to
   * 'contado'). Restores the legacy POS `settings.pos.default_payment_form`.
   */
  readonly initialMode = input<PaymentMode>('contado');
  /** Terms the credit plan opens with; the cashier can still change them. */
  readonly initialCreditTerms = input<Partial<CreditTerms> | null>(null);
  /**
   * Presentational layout. `flat` (default) keeps the classic single-scroll
   * stack untouched; `stepped` renders an opt-in vertical sub-wizard
   * (mode → method → amount) with the keypad docked to the right.
   */
  readonly layout = input<PaymentCollectorLayout>('flat');

  /**
   * Visual variant. `default` keeps today's rendering for every context.
   * `pos-flat` (POS only) renders the single-section cobro: segmented
   * Contado/Crédito + Pago único/Multimétodo + Propina chip, every enabled
   * method in ONE full-width row, one amount input (no quick amounts) and the
   * partial-payment (abono) rules. The collector has no submit/back buttons of
   * its own, so the parent drives the CTA through `triggerSubmit()`.
   */
  readonly variant = input<PaymentCollectorVariant>('default');
  /**
   * `pos-flat` only: allow a contado payment below the total (abono). The
   * submit then carries `partial: true`, `paidAmount` and `legs`. Default
   * false keeps the exact-total rule.
   */
  readonly allowPartial = input<boolean>(false);

  /**
   * QUI-1287 — abono a una venta a crédito. En «Varios métodos» la suma de los
   * tramos ES el abono: puede ser menor al saldo (`remainingBalance`) pero nunca
   * mayor, y admite también Wallet y Wompi (uno) si el catálogo los ofrece.
   * «Contra entrega» no se ofrece, con uno ni con varios métodos. Apagado (por
   * defecto) nada cambia para contado y POS.
   */
  readonly creditAbono = input<boolean>(false);

  // ── Capability inputs (undefined → context default) ────────────────────
  // NOTE: signal inputs cannot be `private` (NG1053), and because a parent
  // template binds them by their alias they must be public (`protected` trips
  // TS2445 on external binding). The alias is the real public knob.
  readonly allowCashIn = input<boolean | undefined>(undefined, { alias: 'allowCash' });
  readonly allowReferenceIn = input<boolean | undefined>(undefined, { alias: 'allowReference' });
  readonly allowTipIn = input<boolean | undefined>(undefined, { alias: 'allowTip' });
  readonly allowCreditIn = input<boolean | undefined>(undefined, { alias: 'allowCredit' });
  readonly allowWompiIn = input<boolean | undefined>(undefined, { alias: 'allowWompi' });
  readonly allowWalletIn = input<boolean | undefined>(undefined, { alias: 'allowWallet' });
  readonly requireCustomerIn = input<boolean | undefined>(undefined, { alias: 'requireCustomer' });
  readonly allowAmountOverrideIn = input<boolean | undefined>(undefined, { alias: 'allowAmountOverride' });
  readonly showKeypadIn = input<boolean | undefined>(undefined, { alias: 'showKeypad' });
  /** 5a2 — split-contado (legs) mode. Undefined → context default. */
  readonly allowMultiTenderIn = input<boolean | undefined>(undefined, { alias: 'allowMultiTender' });
  /** Incremented by parent shells to explicitly trigger a state reset (e.g. on intent flip) */
  readonly paymentResetKey = input<number>(0);
  /**
   * QUI-1160 (PR #1683 P1-2): the parent allows a sale with nothing to charge.
   * While the total is $0 the collector asks for no method: one «Sin costo»
   * step, and the submit carries `noCharge: true` with no payment method.
   */
  readonly allowNoCharge = input<boolean>(false);

  // ── Outputs ────────────────────────────────────────────────────────────
  readonly submit = output<PaymentSubmit>();
  readonly closed = output<void>();
  readonly methodSelected = output<PaymentMethod>();
  readonly requestCustomer = output<void>();
  readonly walletLookup = output<{ id: number | string }>();
  /**
   * Emitted when the operator confirms the Monto sub-step via the in-panel
   * "Aceptar" button (stepped POS layout). The parent (shell) owns the timing:
   * it waits for the green collapse animation (~420ms) before advancing or
   * finalizing. Never fires in the flat layout.
   */
  readonly amountConfirmed = output<void>();

  // ── Form controls (each concern isolated) ──────────────────────────────
  readonly cashReceivedControl = new FormControl<number>(0, { nonNullable: true });
  readonly tipControl = new FormControl<number>(0, { nonNullable: true });
  readonly amountOverrideControl = new FormControl<number | null>(null);
  readonly referenceControl = new FormControl<string>('', { nonNullable: true });

  // T1 — metadatos de la propina. `tipControl` lleva el monto crudo
  // que tipea el operador; `tipType` decide si ese valor se interpreta
  // como porcentaje (0-100) o como monto libre. `tipWaiterId` es
  // opcional: el mostrador sin meseros puede cobrar sin este dato.
  // Los tres viven como signals independientes (zoneless) y se
  // serializan al PaymentSubmit via `buildSubmit` con camelCase
  // (tipType / tipValue / tipWaiterId); el consumidor los traduce
  // a snake_case al backend.
  readonly tipType = signal<'percentage' | 'fixed'>('fixed');
  readonly tipExpanded = signal(false);
  readonly tipWaiterId = signal<number | null>(null);
  /** Casilla «Pago incluye propina» (propina sugerida). Desmarcada por defecto. */
  readonly suggestedTipAccepted = signal(false);
  /**
   * Última propina ya sumada a los tramos del cobro múltiple. Sirve para
   * aplicar solo el delta cuando la propina cambia (ver `syncLegsToTip`).
   */
  private lastAppliedTipToLegs = 0;
  /**
   * La propina está activa: el `allowTip` del contexto es el techo, el cobro
   * debe ser de contado y, si hay política, ésta debe estar activa.
   */
  readonly tipsOn = computed<boolean>(() => {
    if (!this.config().allowTip || this.mode() !== 'contado') return false;
    const policy = this.tipPolicy();
    return policy ? isTipPolicyActive(policy) : true;
  });
  /** La tarjeta de propina manual (tipo/monto/mesero) se renderiza. */
  readonly showManualTip = computed<boolean>(() => {
    if (!this.tipsOn()) return false;
    const policy = this.tipPolicy();
    return policy ? policy.manualEnabled : true;
  });
  /** Monto de la propina sugerida sobre la base bruta de productos (0 si no hay). */
  readonly suggestedTipAmount = computed<number>(() => {
    const policy = this.tipPolicy();
    return policy?.suggested
      ? computeSuggestedTip(policy, this.tipBase() ?? this.effectiveBase())
      : 0;
  });
  /** La propina viaja tal cual la sugerida: casilla marcada y sin editar. */
  readonly tipFromSuggested = computed<boolean>(() => {
    const suggested = this.tipPolicy()?.suggested;
    if (!suggested || !this.suggestedTipAccepted()) return false;
    return this.tipType() === suggested.type && Number(this.tip()) === suggested.value;
  });
  /**
   * R5 — label of the compact custom-tip control. With a suggested tip it lives
   * in the same card under «Pago incluye propina» as «Otro monto».
   */
  readonly manualTipLabel = computed<string>(() => {
    const suggested = !!this.tipPolicy()?.suggested;
    if (this.tipExpanded()) return suggested ? 'Otro monto de propina' : 'Propina (opcional)';
    const amount = this.tipAmount();
    if (amount > 0 && !this.tipFromSuggested()) {
      return `${suggested ? 'Otro monto' : 'Propina'} · ${this.currencyFormat.format(amount)}`;
    }
    return suggested ? 'Otro monto' : 'Agregar propina';
  });
  readonly tipValidationError = computed<string | null>(() => {
    if (!this.tipsOn()) return null;
    const raw = Number(this.tip());
    if (!Number.isFinite(raw) || raw < 0) {
      return 'Ingresa una propina válida mayor o igual a cero.';
    }
    if (this.tipType() === 'percentage' && raw > 100) {
      return 'El porcentaje de propina debe estar entre 0 y 100.';
    }
    return null;
  });
  /**
   * Monto final que viaja en `PaymentSubmit.tip` (y se espeja en
   * `tipValue` cuando es 'fixed'). Cuando `tipType='percentage'`,
   * el porcentaje se resuelve contra `tipBase()` (productos brutos) cuando
   * el consumidor lo conoce, o `effectiveBase()` para otros contextos; el resultado
   * redondeado a 2 decimales es el monto que se persiste. El %
   * crudo se descarta después del cálculo (regla del dueño: la
   * propina pactada no puede moverse si cambia el subtotal).
   */
  readonly tipAmount = computed<number>(() => {
    const raw = this.tip() || 0;
    if (!Number.isFinite(raw) || raw <= 0 || this.tipValidationError()) return 0;
    if (this.tipType() === 'percentage') {
      return Math.round(((this.tipBase() ?? this.effectiveBase()) * raw) / 100 * 100) / 100;
    }
    return Math.round(raw * 100) / 100;
  });
  /**
   * Texto que muestra el input según el modo. En 'percentage' el
   * placeholder es `0 %`; en 'fixed' queda `0`. El sufijo visible
   * al lado del input (`%` vs símbolo de moneda) lo consume la
   * plantilla via computed.
   */
  readonly tipSuffix = computed<string>(() =>
    this.tipType() === 'percentage' ? '%' : this.currencySymbol(),
  );

  /**
   * T1 — cambio del id del mesero desde el input. Acepta string
   * crudo del DOM (`$any($event.target).value`) y normaliza a
   * `number | null`: vacío → null, valor no-numérico → null,
   * valor <= 0 → null. El mesero es opcional, por lo que un valor
   * inválido NO bloquea el submit; simplemente queda sin atribución.
   */
  onTipWaiterInput(value: string | number | null | undefined): void {
    if (value === null || value === undefined || value === '') {
      this.tipWaiterId.set(null);
      return;
    }
    const n = Number(value);
    this.tipWaiterId.set(Number.isFinite(n) && n > 0 ? n : null);
  }

  /**
   * Casilla «Pago incluye propina»: aplica (o quita) la propina sugerida. Se
   * pinta marcada solo mientras la propina es la sugerida (`tipFromSuggested`):
   * escribir otro monto la desmarca.
   * Handler de evento — nunca effect.
   */
  onSuggestedTipToggle(checked: boolean): void {
    const suggested = this.tipPolicy()?.suggested;
    if (!suggested) return;
    this.suggestedTipAccepted.set(checked);
    if (checked) {
      this.tipType.set(suggested.type);
      this.tipControl.setValue(suggested.value);
      // R5 — aceptar la sugerida no despliega «Otro monto»: ese control solo
      // se abre cuando la persona dio otro monto.
      this.tipExpanded.set(false);
    } else {
      this.tipControl.setValue(0);
      this.tipExpanded.set(false);
    }
    this.syncLegsToTip();
  }

  /** Cambia el tipo de propina (monto / porcentaje) y reajusta los tramos. */
  setTipType(type: 'percentage' | 'fixed'): void {
    this.tipType.set(type);
    this.syncLegsToTip();
  }

  /**
   * Red de seguridad del cobro múltiple: cuando la propina cambia después de
   * repartir el total entre métodos, el delta se suma (o resta) a los últimos
   * tramos para que `remaining` siga en 0. Solo handlers de evento /
   * suscripciones: nunca effect.
   */
  private syncLegsToTip(): void {
    if (!this.multiEnabled() || this.legsForm.length === 0) return;
    const tipNow = this.tipDelta();
    const delta = this.toCents(tipNow) - this.toCents(this.lastAppliedTipToLegs);
    this.lastAppliedTipToLegs = tipNow;
    if (delta === 0) return;
    this.suppressLegEdit = true;
    try {
      this.applyTipDeltaToLegs(delta);
    } finally {
      this.suppressLegEdit = false;
      this.legOneSyncedCents = this.toCents(this.legsForm.at(0).controls.amount.value);
    }
  }

  private applyTipDeltaToLegs(delta: number): void {
    const last = this.legsForm.length - 1;
    if (delta > 0) {
      const cents = this.toCents(this.legsForm.at(last).controls.amount.value);
      this.setLegAmount(last, (cents + delta) / 100);
      return;
    }
    let toRemove = -delta;
    for (let i = last; i >= 0 && toRemove > 0; i--) {
      const cents = this.toCents(this.legsForm.at(i).controls.amount.value);
      const take = Math.min(cents, toRemove);
      if (take <= 0) continue;
      this.setLegAmount(i, (cents - take) / 100);
      toRemove -= take;
    }
  }

  // ── Independent state slices (signals) ──────────────────────────────────
  readonly selectedMethod = signal<PaymentMethod | null>(null);
  readonly mode = signal<PaymentMode>('contado');
  /** Active sub-step index for the `stepped` layout sub-wizard. */
  readonly subStep = signal<number>(0);
  /**
   * Presentational one-shot (stepped POS layout only): when the operator hits
   * "Aceptar" on the Monto sub-step, the Total/detail cards collapse into a
   * green summary row (the shared `subwizard-fill` keyframe) and
   * {@link amountConfirmed} fires. Reset on any wizard navigation and on
   * collector reset.
   */
  readonly amountCollapsed = signal<boolean>(false);
  readonly selectedInstallmentId = signal<number | null>(null);
  /** Two-way bound to the Wompi child; null = incomplete. */
  readonly wompiSlice = signal<WompiSlice | null>(null);
  /** Two-way bound to the credit child; null = no usable plan. */
  readonly creditTerms = signal<CreditTerms | null>(null);
  /** Credit shape the credit child opens with (S3: contra entrega → free). */
  readonly preferredCreditType = signal<'installments' | 'free'>('installments');
  private readonly loadedMethods = signal<PaymentMethod[] | null>(null);

  // ── QUI-728 — multi-cuenta bancaria para transferencia ───────────────────
  /**
   * Cuentas bancarias configuradas para el método `bank_transfer` seleccionado.
   * Se derivan del `custom_config.accounts` del propio método (shape nuevo
   * `{ accounts: BankAccountRef[] }`), nunca de un endpoint contable.
   */
  readonly bankAccounts = signal<BankAccountSelectOption[]>([]);
  /**
   * Clave estable de la cuenta elegida ({@link BankAccountSelectOption.key}). Es lo
   * que gobierna el `<select>` y la compuerta de cobro, NUNCA el id: una cuenta
   * migrada del legado no tiene id y con el id como valor quedaba inelegible.
   */
  readonly selectedBankAccountKey = signal<string | null>(null);
  /** FK `bank_accounts.id` de la cuenta elegida; `null` si la entrada es legado. */
  readonly selectedBankAccountId = signal<number | null>(null);

  /**
   * True once the operator manually edits the tendered cash (keypad / typing),
   * so the re-seed effect stops overwriting their amount. Reset on method change
   * and on collector reset (context change).
   */
  readonly manuallyEditedCash = signal<boolean>(false);
  /** Guards programmatic cash writes so they don't flip {@link manuallyEditedCash}. */
  private readonly suppressCashEdit = signal<boolean>(false);

  // ── Validation flash ────────────────────────────────────────────────────
  /**
   * Dato faltante que se está señalando ahora mismo (destello de 3s). El CTA del
   * cobro NUNCA se deshabilita: se pulsa, y si falta algo el collector lo nombra
   * — un botón habilitado que no responde es un defecto propio (QUI-561).
   */
  readonly flashSection = signal<PaymentFlashSection | null>(null);
  readonly flashMessage = signal<string>('');
  private flashTimeout: ReturnType<typeof setTimeout> | null = null;

  // ── Reactive bridges (never read FormControl.value inside computeds) ────
  readonly cashReceived = toSignal(this.cashReceivedControl.valueChanges, { initialValue: 0 });
  readonly tip = toSignal(this.tipControl.valueChanges, { initialValue: 0 });
  readonly amountOverride = toSignal(this.amountOverrideControl.valueChanges, { initialValue: null });
  readonly referenceValue = toSignal(this.referenceControl.valueChanges, { initialValue: '' });

  readonly PaymentMethodType = PaymentMethodType;

  /** Synthetic method echoed back for credito-mode submits. */
  private readonly CREDIT_METHOD: PaymentMethod = {
    id: '',
    type: 'credit',
    name: 'Crédito',
    icon: 'calendar',
    enabled: true,
  };

  /** QUI-1160: synthetic method echoed back for a sale with nothing to charge. */
  private readonly NO_CHARGE_METHOD: PaymentMethod = {
    id: '',
    type: 'no_charge',
    name: 'Sin costo',
    icon: 'gift',
    enabled: true,
  };

  // ── Effective config (context defaults merged with explicit overrides) ──
  readonly config = computed<PaymentCollectorConfig>(() => {
    const base = DEFAULT_CONFIG_BY_CONTEXT[this.context()] ?? DEFAULT_CONFIG_BY_CONTEXT.generic;
    return {
      allowCash: this.allowCashIn() ?? base.allowCash,
      allowReference: this.allowReferenceIn() ?? base.allowReference,
      allowTip: this.allowTipIn() ?? base.allowTip,
      allowCredit: this.allowCreditIn() ?? base.allowCredit,
      allowWompi: this.allowWompiIn() ?? base.allowWompi,
      allowWallet: this.allowWalletIn() ?? base.allowWallet,
      requireCustomer: this.requireCustomerIn() ?? base.requireCustomer,
      allowAmountOverride: this.allowAmountOverrideIn() ?? base.allowAmountOverride,
      showKeypad: this.showKeypadIn() ?? base.showKeypad,
      allowMultiTender: this.allowMultiTenderIn() ?? base.allowMultiTender,
    };
  });

  /** True when the POS single-section cobro is rendered. */
  readonly isPosFlat = computed<boolean>(() => this.variant() === 'pos-flat');
  /** In POS the payment reference is always optional (never blocks the gate). */
  readonly referenceOptional = computed<boolean>(() => this.context() === 'pos');
  /** Abono (payment below the total) is offered in this collector. */
  readonly partialAllowed = computed<boolean>(
    () => this.isPosFlat() && this.allowPartial() && this.mode() === 'contado' && !this.noChargeActive(),
  );
  /** Methods whose amount is typed by the cashier in `pos-flat` (single mode). */
  private isAmountEditableMethod(method: PaymentMethod | null): boolean {
    if (!method) return false;
    switch (method.type) {
      case PaymentMethodType.CASH:
      case PaymentMethodType.CARD:
      case PaymentMethodType.BANK_TRANSFER:
      case PaymentMethodType.VOUCHER:
      case PaymentMethodType.PAYPAL:
        return !this.isManual(method);
      default:
        return false;
    }
  }
  /** `pos-flat` single mode with an editable amount input. */
  readonly amountEditable = computed<boolean>(
    () => this.isPosFlat() && !this.multiEnabled() && this.isAmountEditableMethod(this.selectedMethod()),
  );

  // ── Stepped sub-wizard (presentation only; drives `layout==='stepped'`) ──
  /**
   * QUI-1160: nothing to charge (allowed by the parent and a $0 total, tip
   * included). No mode, no method, no amount: a single «Sin costo» step.
   */
  readonly noChargeActive = computed<boolean>(
    () => this.allowNoCharge() && this.effectiveTotal() <= 0,
  );
  /** When credit is exposed, sub-step 0 is the "Forma de pago" (mode) picker. */
  readonly hasModoStep = computed<boolean>(
    () => this.config().allowCredit && !this.noChargeActive(),
  );
  /** Index of the first sub-step after the (optional) mode picker. */
  readonly modoOffset = computed<number>(() => (this.hasModoStep() ? 1 : 0));
  /** Index of the "Monto" sub-step in contado mode (the «Sin costo» step when nothing is charged). */
  readonly montoIndex = computed<number>(() =>
    this.noChargeActive() ? 0 : this.modoOffset() + 1,
  );
  readonly subSteps = computed<StepsLineItem[]>(() => {
    if (this.noChargeActive()) return [{ label: 'Sin costo' }];
    const modo: StepsLineItem[] = this.hasModoStep() ? [{ label: 'Forma de pago' }] : [];
    if (this.mode() === 'credito') return [...modo, { label: 'Plan de crédito' }];
    return [...modo, { label: 'Método' }, { label: 'Monto' }];
  });

  // ── Method cards ────────────────────────────────────────────────────────
  readonly resolvedMethods = computed<PaymentMethod[]>(() => {
    const cfg = this.config();
    const base = this.paymentMethods() ?? this.loadedMethods() ?? [];
    return base.filter((m) => {
      switch (m.type) {
        case PaymentMethodType.WALLET:
          return cfg.allowWallet;
        case PaymentMethodType.WOMPI:
          return cfg.allowWompi;
        case PaymentMethodType.CASH_ON_DELIVERY:
          // QUI-1287: una promesa de pago no abona una venta a crédito.
          return !this.creditAbono();
        case PaymentMethodType.CASH:
          return cfg.allowCash;
        case PaymentMethodType.BANK_TRANSFER:
          // QUI-728 — destado vacío: solo ocultamos la opción cuando CONOCEMOS
          // el `accounts` del método y está vacío. Si la lista no está
          // disponible (método sin `original`, back-compat), se muestra y el
          // destado vacío se maneja inline al seleccionarlo.
          {
            const accounts = (m.original as any)?.custom_config?.accounts;
            if (Array.isArray(accounts) && accounts.length === 0) return false;
            return true;
          }
        default:
          return true;
      }
    });
  });

  readonly manualCards = computed<PaymentMethod[]>(() =>
    this.manualMethods().map((m) => ({
      id: 'manual:' + m.value,
      type: m.value,
      name: m.label,
      icon: m.icon ?? 'wallet',
      enabled: true,
    })),
  );

  readonly allCards = computed<PaymentMethod[]>(() => [
    ...this.resolvedMethods(),
    ...this.manualCards(),
  ]);

  readonly installmentOptions = computed(() =>
    (this.installments() ?? []).map((inst: any, index: number) => {
      const id = Number(inst?.id ?? inst?.installment_id ?? 0);
      const st = String(inst?.state ?? inst?.status ?? '').toLowerCase();
      const isPaid = st === 'paid' || Boolean(inst?.paid_at);
      const isForgiven = st === 'forgiven';
      const isPartial = st === 'partial';
      const disabled = isPaid || isForgiven;

      let label = inst?.label;
      if (!label) {
        const num = inst?.installment_number ?? inst?.number ?? index + 1;
        const parts: string[] = [`Cuota ${num}`];

        const dateStr = this.formatInstallmentDate(inst?.due_date ?? inst?.date);
        if (dateStr) {
          parts.push(dateStr);
        }

        const rawAmount =
          inst?.remaining_balance != null && Number(inst.remaining_balance) > 0
            ? Number(inst.remaining_balance)
            : Number(inst?.amount ?? 0);

        const formattedAmount = this.currencyFormat.format(rawAmount);

        let amountText = `(${formattedAmount})`;
        if (isPaid) {
          amountText = `(${formattedAmount} - Pagada)`;
        } else if (isForgiven) {
          amountText = `(${formattedAmount} - Condonada)`;
        } else if (isPartial) {
          amountText = `(${formattedAmount} pendiente)`;
        }

        label = `${parts.join(' - ')} ${amountText}`;
      }

      return {
        value: id,
        label,
        amount: Number(inst?.amount ?? 0),
        disabled,
      };
    }),
  );

  // ── Derived amounts ──────────────────────────────────────────────────────
  readonly effectiveBase = computed<number>(() =>
    this.isAbonoMulti()
      ? (this.remainingBalance() ?? this.amount())
      : this.abonoTarget(),
  );
  /** Monto sugerido: el digitado o el de la cuota elegida; si no, el saldo. */
  readonly abonoTarget = computed<number>(
    () => this.amountOverride() ?? this.remainingBalance() ?? this.amount(),
  );
  /** Abono a crédito repartido en tramos: el tope es el saldo, no el total. */
  readonly isAbonoMulti = computed<boolean>(() => this.creditAbono() && this.multiEnabled());
  /** Lo que se cobra ahora: en un abono por tramos, su suma. */
  readonly chargeTotal = computed<number>(() =>
    this.isAbonoMulti() ? this.legsTotal() : this.effectiveTotal(),
  );

  /** Lo que la propina marcada le suma (o resta) a `effectiveBase()`. */
  private readonly tipDelta = computed<number>(() => {
    const tip = this.tipsOn() ? this.tipAmount() : 0;
    if (tip > 0) return tip - this.replaceableTip();
    return this.priorTipRemoved() ? -this.priorTip() : 0;
  });

  /**
   * Propina que el total ya trae y que ninguna nueva reemplaza: se muestra para
   * que el cajero sepa de dónde sale la diferencia. 0 = nada que mostrar.
   */
  readonly priorTip = computed<number>(() => {
    if (this.mode() !== 'contado' || (this.tipsOn() && this.tipAmount() > 0)) return 0;
    const tip = this.replaceableTip();
    return tip > 0 && this.effectiveBase() > tip ? tip : 0;
  });

  /** Quita (o devuelve) la propina que la cuenta ya traía. */
  setPriorTipRemoved(removed: boolean): void {
    this.priorTipRemoved.set(removed);
    this.syncLegsToTip();
  }

  readonly effectiveTotal = computed<number>(() => this.effectiveBase() + this.tipDelta());

  readonly isCashSelected = computed(() => this.selectedMethod()?.type === PaymentMethodType.CASH);
  readonly isWalletSelected = computed(() => this.selectedMethod()?.type === PaymentMethodType.WALLET);
  readonly isWompiSelected = computed(() => this.selectedMethod()?.type === PaymentMethodType.WOMPI);
  readonly isBankTransferSelected = computed(
    () => this.selectedMethod()?.type === PaymentMethodType.BANK_TRANSFER,
  );

  /**
   * Cuentas configuradas del método `bank_transfer` en uso (seleccionado). Cada
   * método trae su propio `custom_config.accounts`; solo interesa el del método
   * activo.
   */
  readonly selectedBankAccounts = computed<BankAccountSelectOption[]>(() =>
    this.bankAccounts(),
  );
  /** Conocimiento de que el método `bank_transfer` activo tiene >= 1 cuenta. */
  readonly bankTransferConfigured = computed<boolean>(
    () => this.selectedBankAccounts().length > 0,
  );

  readonly change = computed<number>(() =>
    this.isCashSelected() ? Math.max(0, (this.cashReceived() || 0) - this.effectiveTotal()) : 0,
  );

  readonly isCashInsufficient = computed(
    () => this.isCashSelected() && (this.cashReceived() || 0) < this.effectiveTotal(),
  );

  readonly missingAmount = computed(() =>
    this.isCashInsufficient() ? this.effectiveTotal() - (this.cashReceived() || 0) : 0,
  );

  /**
   * Amount actually collected now. Single editable method: the typed amount
   * capped at the total (cash may be tendered above it: that is change).
   * Multi: Σ legs. Otherwise the whole total.
   */
  readonly paidAmount = computed<number>(() => {
    const total = this.effectiveTotal();
    if (this.multiEnabled()) return Math.min(this.legsTotal(), total);
    if (this.amountEditable()) return Math.min(this.cashReceived() || 0, total);
    return total;
  });
  /** Abono: contado payment above zero and below the total. */
  readonly isPartialPayment = computed<boolean>(
    () =>
      this.partialAllowed() &&
      (this.multiEnabled() || this.amountEditable()) &&
      this.paidAmount() > 0 &&
      this.toCents(this.paidAmount()) < this.toCents(this.effectiveTotal()),
  );
  /** Non-cash direct method typed above the total (only cash may exceed it). */
  readonly nonCashOverTotal = computed<boolean>(
    () =>
      this.amountEditable() &&
      !this.isCashSelected() &&
      this.toCents(this.cashReceived() || 0) > this.toCents(this.effectiveTotal()),
  );
  /**
   * Short hint naming why the cobro is blocked by the transfer destination
   * account (the one requirement the CTA must explain next to the button).
   */
  readonly bankAccountHint = computed<string | null>(() => {
    if (this.mode() !== 'contado' || this.noChargeActive()) return null;
    const missing = this.multiEnabled()
      ? this.legs().some((l) => l.methodType === PaymentMethodType.BANK_TRANSFER && l.bankAccountId == null)
      : this.isBankTransferSelected() && this.selectedBankAccountKey() == null;
    return missing ? 'Elige la cuenta de destino de la transferencia' : null;
  });

  /** True when the selected method needs a manual reference string. */
  readonly needsReference = computed<boolean>(() => {
    const method = this.selectedMethod();
    if (!method || !this.config().allowReference) return false;
    if (this.isManual(method)) return false;
    if (method.type === PaymentMethodType.WOMPI) return false;
    // Contra entrega no captura referencia: la orden queda pending.
    if (method.type === PaymentMethodType.CASH_ON_DELIVERY) return false;
    const type = String(method.type);
    return (method.requiresReference ?? requiresReferenceFor(type)) || acceptsOptionalReferenceFor(type);
  });

  /** The reference blocks the gate only outside POS (optional there) and never for Datáfono. */
  readonly referenceRequired = computed<boolean>(
    () =>
      this.needsReference() &&
      !this.referenceOptional() &&
      !acceptsOptionalReferenceFor(String(this.selectedMethod()?.type)),
  );

  readonly referenceLabel = computed<string>(() => {
    const method = this.selectedMethod();
    if (!method) return 'Referencia';
    const label = method.referenceLabel || resolveReferenceLabel(String(method.type));
    // R6 — an optional reference (POS, Datáfono) says so in every layout.
    return this.needsReference() && !this.referenceRequired() ? `${label} (opcional)` : label;
  });

  readonly walletSufficient = computed<boolean>(() => {
    const info = this.walletInfo();
    return !!info && info.balance >= this.effectiveTotal();
  });

  /** Suggested round cash amounts for quick tender. */
  readonly quickAmounts = computed<number[]>(() => {
    const total = this.effectiveTotal();
    if (total <= 0) return [];
    const roundUp = (step: number) => Math.ceil(total / step) * step;
    const candidates = [total, roundUp(1000), roundUp(5000), roundUp(10000), roundUp(20000), roundUp(50000)];
    return Array.from(new Set(candidates))
      .filter((v) => v >= total)
      .sort((a, b) => a - b)
      .slice(0, 4);
  });

  // ── Multi-tender legs (5a2) ──────────────────────────────────────────────
  // Split-contado mode: the total is covered by 1..maxMultiLegs direct-method
  // legs instead of a single method. Active only while `multiEnabled()`; the
  // single-method state (selectedMethod, cash control, …) is left untouched so
  // toggling multi off restores it. Gate + submit read ONLY the `legs` signal.
  readonly multiEnabled = signal<boolean>(false);
  /** Backend cap mirrored: `payments[]` accepts 2..5 legs (`@ArrayMaxSize(5)`). */
  readonly maxMultiLegs = 5;
  /**
   * QUI-576 (P2-1) — true en cuanto el cajero cambia a mano el monto del
   * tramo 1. Mientras sea false y exista un solo tramo, el tramo 1 sigue a
   * `effectiveTotal()` (p. ej. el neto con retención que llega un ciclo
   * después de activar Multimétodo). Mismo patrón que {@link manuallyEditedCash}.
   */
  readonly manuallyEditedLegs = signal<boolean>(false);
  /** Último monto (centavos) que el código escribió en el tramo 1. */
  private legOneSyncedCents: number | null = null;
  /** Guarda las escrituras programáticas para que no marquen edición manual. */
  private suppressLegEdit = false;
  /**
   * QUI-576 (P3-5) — al pasar de 1 a 2 tramos el total puede cambiar (un solo
   * tramo Wallet cobra el bruto; con dos tramos se cobra el neto). Si el
   * tramo 1 no fue editado a mano, se resincroniza al nuevo
   * `effectiveTotal()` mientras el tramo 2 siga en 0.
   */
  private resyncLegOneAfterAdd = false;

  /**
   * Per-leg controls. Created/destroyed ONLY from event-handler methods
   * (`setMultiEnabled`/`addLeg`/`removeLeg`/`resetState`, the last inside
   * `untracked`) — never inside a computed/effect body.
   */
  readonly legsForm = new FormArray<FormGroup<MultiLegFormControls>>([]);

  /** Multi legs derived from the form (method resolved against the catalog). */
  readonly legs = toSignal(
    this.legsForm.valueChanges.pipe(
      startWith(this.legsForm.getRawValue()),
      map((rows: MultiLegRowValue[]) => rows.map((row) => this.toPaymentLeg(row))),
    ),
    { initialValue: [] as PaymentLeg[] },
  );

  /** Σ of leg amounts (display; validity compares in cents via `remaining`). */
  readonly legsTotal = computed<number>(() =>
    this.legs().reduce((sum, leg) => sum + (Number(leg.amount) || 0), 0),
  );

  /**
   * Signed remainder in favor of the total: >0 = "Falta", <0 = "Sobra", 0 =
   * exact. Computed in cents so float dust never blocks the gate.
   */
  readonly remaining = computed<number>(
    () => (this.toCents(this.effectiveTotal()) - this.toCents(this.legsTotal())) / 100,
  );

  readonly multiWalletAmount = computed<number>(() =>
    this.legs().filter((leg) => leg.methodType === PaymentMethodType.WALLET)
      .reduce((sum, leg) => sum + leg.amount, 0),
  );
  readonly hasWalletLeg = computed<boolean>(() =>
    this.multiEnabled() && this.legs().some((leg) => leg.methodType === PaymentMethodType.WALLET),
  );
  readonly multiWalletSufficient = computed<boolean>(() =>
    !this.hasWalletLeg() || (!!this.customer() && !!this.walletInfo() &&
      this.toCents(this.walletInfo()!.balance) >= this.toCents(this.multiWalletAmount())),
  );
  /** Un tramo Wompi exige elegir el medio en línea y completar sus datos. */
  readonly hasWompiLeg = computed<boolean>(() =>
    this.multiEnabled() && this.legs().some((leg) => leg.methodType === PaymentMethodType.WOMPI),
  );

  /** Multi gate body: non-empty, ≤ cap, Σ == total, every leg valid on its own. */
  readonly isMultiValid = computed<boolean>(() => {
    const legs = this.legs();
    if (legs.length === 0 || legs.length > this.maxMultiLegs) return false;
    if (this.remaining() < 0) return false;
    if (this.hasWompiLeg() && this.wompiSlice() == null) return false;
    if (this.remaining() > 0 && !this.creditAbono()) {
      // Abono across several methods: only direct methods, never wallet.
      if (!this.partialAllowed() || this.legsTotal() <= 0) return false;
      if (legs.some((l) => l.methodType === PaymentMethodType.WALLET)) return false;
    }
    if (legs.filter((l) => l.methodType === PaymentMethodType.CASH).length > 1) return false;
    if (!this.multiWalletSufficient()) return false;
    return legs.every((leg) => this.isLegValid(leg));
  });

  /**
   * Catalog methods allowed as legs: the direct five (cash, card,
   * bank_transfer, voucher, paypal) with a numeric row id. Cash drops out once
   * any leg uses it (single-cash rule); per-leg pickers use
   * {@link directMethodsForLeg} so a leg keeps its own method selectable.
   */
  readonly directMethods = computed<PaymentMethod[]>(() =>
    this.resolvedMethods().filter((m) => this.canBeLeg(m, this.legs())),
  );

  /**
   * Whether `method` can be a leg next to `others`. Cash and Wompi are used at
   * most once; `ownId` keeps a leg's current method selectable.
   */
  private canBeLeg(method: PaymentMethod, others: PaymentLeg[], ownId?: number): boolean {
    const rowId = this.methodRowId(method);
    if (rowId == null) return false;
    const freeOrOwn = () =>
      rowId === ownId || !others.some((leg) => leg.methodType === method.type);
    switch (method.type) {
      case PaymentMethodType.CASH:
        return freeOrOwn();
      case PaymentMethodType.CARD:
      case PaymentMethodType.BANK_TRANSFER:
      case PaymentMethodType.VOUCHER:
      case PaymentMethodType.PAYPAL:
        return true;
      case PaymentMethodType.WALLET:
        return (this.context() === 'pos' || this.creditAbono()) && this.config().allowWallet;
      case PaymentMethodType.WOMPI:
        return this.creditAbono() && this.config().allowWompi && freeOrOwn();
      default:
        return false;
    }
  }

  /**
   * QUI-1159 — methods offered for the credit initial payment: direct methods
   * with a real row id. Wallet and Wompi stay out: this path records the
   * payment as already received, it neither debits a wallet nor charges a
   * gateway. Bank transfer stays even without configured accounts so the
   * credit panel can explain why it cannot be confirmed yet.
   */
  readonly creditInitialMethods = computed<PaymentMethod[]>(() => {
    const cfg = this.config();
    const base = this.paymentMethods() ?? this.loadedMethods() ?? [];
    return base.filter((m) => {
      if (this.methodRowId(m) == null) return false;
      switch (m.type) {
        case PaymentMethodType.CASH:
          return cfg.allowCash;
        case PaymentMethodType.CARD:
        case PaymentMethodType.BANK_TRANSFER:
        case PaymentMethodType.VOUCHER:
        case PaymentMethodType.PAYPAL:
          return true;
        default:
          return false;
      }
    });
  });

  /**
   * QUI-1159 — destination accounts per transfer method for the credit initial
   * payment. Same list as the regular charge: linked accounts (real
   * `bank_accounts.id`, posted to that bank) and legacy entries (no id, the
   * payment lands in «Pagos sin asignar»), so migrated stores keep working.
   */
  readonly creditBankAccountsByMethod = computed<Record<string, BankAccountSelectOption[]>>(() => {
    const byMethod: Record<string, BankAccountSelectOption[]> = {};
    for (const m of this.creditInitialMethods()) {
      if (m.type !== PaymentMethodType.BANK_TRANSFER) continue;
      byMethod[String(m.id)] = this.bankAccountsFor(m);
    }
    return byMethod;
  });

  /** Qué falta para poder cobrar, para decirlo junto al botón apagado; `null` si nada. */
  readonly missingHint = computed<string | null>(() =>
    this.canSubmit() ? null : (this.getFirstValidationError()?.message ?? null),
  );

  // ── The single submit gate ───────────────────────────────────────────────
  /**
   * Gate del COBRO real: única puerta de {@link triggerSubmit}. Exige todo lo de
   * {@link canConfirmAmount} MÁS el cliente cuando `config().requireCustomer`.
   */
  readonly canSubmit = computed<boolean>(() => this.evaluateGate(true));

  /**
   * Gate de la CONFIRMACIÓN DE MONTO (sub-paso "Monto" del layout stepped).
   * Idéntico a {@link canSubmit} salvo que NO aplica `config().requireCustomer`:
   * el cliente obligatorio se exige al cobrar, no al confirmar el monto, porque
   * el orden de pasos del POS puede capturarlo después (QUI-561).
   *
   * Wallet y crédito son la excepción y sí siguen exigiendo cliente aquí: su
   * monto se DERIVA del cliente (saldo disponible / plan de cuotas), así que sin
   * cliente no hay monto que confirmar.
   */
  readonly canConfirmAmount = computed<boolean>(() => this.evaluateGate(false));

  /**
   * Cuerpo compartido por ambos gates — misma validación, una sola fuente.
   * `requireCustomerCheck` gobierna SOLO la guarda genérica
   * `config().requireCustomer`; las guardas de cliente propias de wallet y
   * crédito son incondicionales.
   */
  private evaluateGate(requireCustomerCheck: boolean): boolean {
    if (this.isProcessing()) return false;
    const cfg = this.config();

    // QUI-1160: nothing to charge, so no method, cash or reference to check.
    if (this.noChargeActive()) {
      return !(requireCustomerCheck && cfg.requireCustomer && !this.customer());
    }

    if (this.mode() === 'credito') {
      if (!cfg.allowCredit) return false;
      if (!this.customer()) return false; // credit always needs a customer
      if (this.effectiveBase() <= 0) return false;
      return this.creditTerms() != null;
    }

    if (this.tipValidationError()) return false;

    // 5a2 — multi-tender contado: the legs carry the whole validation.
    if (this.multiEnabled()) {
      if (!cfg.allowMultiTender) return false;
      if (requireCustomerCheck && cfg.requireCustomer && !this.customer()) return false;
      return this.isMultiValid();
    }

    const method = this.selectedMethod();
    if (!method) return false;
    const type = method.type;

    if (type === PaymentMethodType.WALLET) {
      if (!this.customer()) return false;
      return this.walletSufficient();
    }

    if (requireCustomerCheck && cfg.requireCustomer && !this.customer()) return false;

    if (type === PaymentMethodType.WOMPI) {
      return this.wompiSlice() != null;
    }

    if (this.amountEditable()) {
      // `pos-flat`: one amount input for every direct method. Below the total
      // it is an abono (only when the parent allows it); above it only cash
      // (change). Transfer still needs its destination account (below).
      const typed = this.toCents(this.cashReceived() || 0);
      const total = this.toCents(this.effectiveTotal());
      if (typed <= 0) return false;
      if (typed < total && !this.partialAllowed()) return false;
      if (typed > total && type !== PaymentMethodType.CASH) return false;
    } else if (type === PaymentMethodType.CASH) {
      return (this.cashReceived() || 0) >= this.effectiveTotal();
    }

    if (type === PaymentMethodType.CASH_ON_DELIVERY) {
      // Pago contra entrega: la orden queda pending; el processor backend
      // devuelve 'pending'. No exige monto recibido ni referencia.
      return true;
    }

    if (type === PaymentMethodType.BANK_TRANSFER) {
      // QUI-728 — sin cuentas configuradas el cobro debe bloquearse (destado
      // vacío), y aun con cuentas el cajero debe elegir una. Se suma a la
      // referencia: ambas se exigen.
      if (this.selectedBankAccounts().length === 0) return false;
      if (this.selectedBankAccountKey() == null) return false;
    }

    if (this.referenceRequired()) {
      return this.referenceValue().trim().length >= 1;
    }

    return true;
  }

  constructor() {
    // Single reset effect. Tracks context() and paymentResetKey(); all writes happen inside
    // untracked() so no cross-slice dependency is created.
    effect(() => {
      this.context();
      this.paymentResetKey();
      untracked(() => this.resetState());
    });

    // La propina cambió (casilla, tipeo en la tarjeta): reajusta los tramos.
    // Suscripción, no effect: escribe estado de formulario.
    this.tipControl.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.syncLegsToTip());

    // Flag genuine operator edits to the cash amount (keypad / typing). Skips
    // programmatic writes guarded by suppressCashEdit. Runs outside any reactive
    // context, so a plain subscription (not an effect) is correct here.
    this.cashReceivedControl.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (this.suppressCashEdit()) return;
        this.manuallyEditedCash.set(true);
      });

    // Re-seed the tendered cash with the live total whenever effectiveTotal()
    // changes (e.g. a delivery flete edit upstream lifts amountOverride) — but
    // only while CASH is selected and the operator hasn't manually overridden the
    // amount. Tracks ONLY effectiveTotal(); every cash read/write is inside
    // untracked() and reads the raw control value (never the cashReceived signal),
    // so the effect never re-runs from its own write.
    effect(() => {
      const total = this.effectiveTotal();
      untracked(() => {
        if (this.selectedMethod()?.type !== PaymentMethodType.CASH && !this.amountEditable()) return;
        if (this.manuallyEditedCash()) return;
        if ((this.cashReceivedControl.value ?? 0) !== total) {
          this.setCashProgrammatic(total);
        }
      });
    });

    // QUI-576 (P2-1) — una edición del monto del tramo 1 que NO hizo el código
    // (seed, propina, sync) es del cajero: desde ahí el tramo 1 no se re-siembra.
    this.legsForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (this.suppressLegEdit || this.legsForm.length === 0) return;
        if (this.legOneSyncedCents === null) return;
        const cents = this.toCents(this.legsForm.at(0).controls.amount.value);
        if (cents !== this.legOneSyncedCents) this.manuallyEditedLegs.set(true);
      });

    // QUI-576 (P2-1) — con un solo tramo sin edición manual, el tramo 1 sigue
    // a effectiveTotal() (el [amount] del padre llega un ciclo después de
    // activar Multimétodo, o el preview de retención resuelve tarde). Solo
    // rastrea effectiveTotal(); todo lo demás va en untracked().
    effect(() => {
      const total = this.effectiveTotal();
      untracked(() => {
        // Abono por tramos: el total es un tope, no el monto que se reparte.
        if (!this.multiEnabled() || this.creditAbono()) return;
        if (this.manuallyEditedLegs()) {
          this.resyncLegOneAfterAdd = false;
          return;
        }
        if (this.resyncLegOneAfterAdd) {
          // Un solo intento por cada 1 → 2: la bandera se apaga en el primer
          // paso del effect, resincronice o no.
          this.resyncLegOneAfterAdd = false;
          if (this.legsForm.length === 2) {
            const second = this.toCents(this.legsForm.at(1).controls.amount.value);
            if (second === 0) this.writeLegOneProgrammatic(total);
            return;
          }
        }
        if (this.legsForm.length !== 1) return;
        const current = this.toCents(this.legsForm.at(0).controls.amount.value);
        if (current === this.toCents(total)) {
          this.legOneSyncedCents = current;
          return;
        }
        this.writeLegOneProgrammatic(total);
      });
    });

    // 5a2 — late seed of leg 1: when multi was enabled before the catalog
    // arrived (autoLoad), the first leg appears as soon as methods exist.
    effect(() => {
      if (!this.multiEnabled()) return;
      const methodCount = this.directMethods().length;
      untracked(() => {
        if (this.legsForm.length === 0 && methodCount > 0) this.seedFirstLeg();
      });
    });

    // QUI-1160: nothing to charge keeps the sale «contado» on its only step.
    // Tracks the flag, the mode and the step so a reset cannot leave it on
    // credit or past the «Sin costo» step; writes converge in one pass.
    effect(() => {
      const noCharge = this.noChargeActive();
      const mode = this.mode();
      const step = this.subStep();
      if (!noCharge) return;
      untracked(() => {
        if (mode !== 'contado') this.mode.set('contado');
        if (step !== 0) this.subStep.set(0);
      });
    });

    // A Wallet leg must load the selected customer's AVAILABLE balance.
    effect(() => {
      const customerId = this.customer()?.id;
      const needsWallet = this.hasWalletLeg();
      untracked(() => {
        if (needsWallet && customerId != null) this.walletLookup.emit({ id: customerId });
      });
    });

    this.destroyRef.onDestroy(() => {
      if (this.flashTimeout) clearTimeout(this.flashTimeout);
    });
  }

  ngOnInit(): void {
    if (this.autoLoad() && !this.paymentMethods()) {
      this.catalog
        .getEnabledMethods()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((methods) => this.loadedMethods.set(methods));
    }
  }

  // ── Public API used by the wrapper / parent ──────────────────────────────
  triggerSubmit(): void {
    if (!this.canSubmit()) return;
    this.submit.emit(this.buildSubmit());
  }

  emitClose(): void {
    this.closed.emit();
  }

  /**
   * Nombra el primer dato faltante del cobro y lo destella 3s bajo el sub-paso
   * activo. La invoca el padre cuando un CTA habilitado no pudo avanzar, para que
   * el POS diga QUÉ falta en vez de quedarse mudo (QUI-561). No-op si no falta
   * nada o si el cobro está en curso.
   */
  flashValidation(): void {
    const error = this.getFirstValidationError();
    if (!error) return;
    this.flashSection.set(error.section);
    if (error.section === 'tip') this.tipExpanded.set(true);
    this.flashMessage.set(error.message);
    // Wallet/crédito sin cliente: el collector no captura clientes, así que se lo
    // pide al padre por el mismo escape que ya usan setMode('credito') y
    // selectMethod(WALLET).
    if (error.requestCustomer) this.requestCustomer.emit();
    if (this.flashTimeout) clearTimeout(this.flashTimeout);
    this.flashTimeout = setTimeout(() => {
      this.flashSection.set(null);
      this.flashMessage.set('');
    }, 3000);
  }

  // ── Interaction handlers ─────────────────────────────────────────────────
  setMode(mode: PaymentMode): void {
    this.amountCollapsed.set(false);
    this.mode.set(mode);
    if (mode === 'credito' && !this.customer()) {
      this.requestCustomer.emit();
    }
    // In the stepped layout, choosing the mode advances past the mode picker:
    // contado → Método, credito → Plan de crédito (both = modoOffset).
    if (this.layout() === 'stepped') this.subStep.set(this.modoOffset());
  }

  /**
   * cod-auto-invoicing S3 — switches the sale to free credit (fiado libre).
   * Returns false, changing nothing, when credit is not offered here or there
   * is no customer: the caller then keeps the sale as contado (never blocks).
   */
  switchToFreeCredit(): boolean {
    if (!this.config().allowCredit || !this.customer()) return false;
    this.selectedMethod.set(null);
    this.preferredCreditType.set('free');
    this.setMode('credito');
    return true;
  }

  /** Jump the stepped sub-wizard to a given sub-step (clamped to range). */
  goToSubStep(i: number): void {
    this.amountCollapsed.set(false);
    if (i >= 0 && i < this.subSteps().length) this.subStep.set(i);
  }

  /**
   * Stepped layout: confirm the Monto sub-step. Guarded por
   * {@link canConfirmAmount} — NO por `canSubmit` — porque el cliente obligatorio
   * se exige al cobrar, no al confirmar el monto. Collapses the Total/detail cards
   * (shared green one-shot fill) and emits {@link amountConfirmed} so the shell
   * advances/finalizes after the animation.
   */
  confirmAmount(): void {
    if (!this.canConfirmAmount()) return;
    this.amountCollapsed.set(true);
    this.amountConfirmed.emit();
  }

  /** Re-expand the Monto cards after a collapse (click on the summary row). */
  expandAmount(): void {
    this.amountCollapsed.set(false);
  }

  /**
   * CP-pos-checkout-enter-focus (step A.1) — Enter dedicado del collector,
   * invocado desde los inputs del sub-paso Monto/detalle con stopPropagation
   * para que el shell no lo procese dos veces. Un Enter = máximo un submit:
   * stepped+credito → submit directo (o flash); stepped contado pre-Monto →
   * mismo avance que `advanceSubStepOrConfirm` del payment-step (Forma→
   * modoOffset, Método con método elegido→montoIndex, Método sin elegir→
   * flash); stepped en Monto → confirmAmount (o flash); flat → submit (o flash).
   */
  handleEnter(event?: Event): void {
    void event;
    if (this.layout() === 'stepped') {
      if (this.mode() === 'credito') {
        if (this.canSubmit()) this.triggerSubmit();
        else this.flashValidation();
        return;
      }
      if (this.subStep() < this.montoIndex()) {
        if (this.subStep() < this.modoOffset()) {
          this.goToSubStep(this.modoOffset());
          // En multi el paso Método ya contiene importes, cuenta y referencia:
          // no llegar a Monto con un «Sobra» u otra combinación inválida.
        } else if (this.multiEnabled() ? !this.isMultiValid() : !this.selectedMethod()) {
          this.flashValidation();
        } else {
          this.goToSubStep(this.montoIndex());
        }
        return;
      }
      if (this.canConfirmAmount()) this.confirmAmount();
      else this.flashValidation();
      return;
    }
    if (this.canSubmit()) this.triggerSubmit();
    else this.flashValidation();
  }

  /**
   * `opts.bankAccountId` preselecciona una cuenta bancaria del método (p.ej. la
   * cuenta a la que el cliente transfirió online al registrar ese pago). Si el
   * id no está entre las cuentas del método se ignora y el cajero elige.
   */
  selectMethod(
    method: PaymentMethod,
    opts?: { advance?: boolean; bankAccountId?: number | null },
  ): void {
    const advance = opts?.advance !== false;
    this.amountCollapsed.set(false);
    // Reset per-method slices so a previous method never leaks state.
    this.wompiSlice.set(null);
    this.referenceControl.setValue('');
    // QUI-728 — la cuenta bancaria elegida pertenece al método activo; al cambiar
    // de método se limpia y se recarga desde el `custom_config.accounts` del nuevo.
    this.selectedBankAccountKey.set(null);
    this.selectedBankAccountId.set(null);
    const methodAccounts = this.bankAccountsFor(method);
    this.bankAccounts.set(methodAccounts);
    if (opts?.bankAccountId != null) {
      const preset = methodAccounts.find((a) => a.id === opts.bankAccountId);
      if (preset) {
        this.selectedBankAccountKey.set(preset.key);
        this.selectedBankAccountId.set(preset.id);
      }
    }
    // A method switch clears any prior manual cash override.
    this.manuallyEditedCash.set(false);

    if (method.type === PaymentMethodType.WALLET) {
      const customer = this.customer();
      if (!customer) {
        this.requestCustomer.emit();
        return; // do not select until a customer exists
      }
      this.selectedMethod.set(method);
      this.methodSelected.emit(method);
      this.walletLookup.emit({ id: customer.id });
      this.setCashProgrammatic(0);
      // A customer existed → the method was really selected: advance to Monto.
      if (advance && this.layout() === 'stepped') this.subStep.set(this.montoIndex());
      return;
    }

    this.selectedMethod.set(method);
    this.methodSelected.emit(method);

    if (method.type === PaymentMethodType.CASH || (this.isPosFlat() && this.isAmountEditableMethod(method))) {
      // `pos-flat`: the single amount input is prefilled with the total for
      // every direct method; the cashier lowers it deliberately (abono).
      this.setCashProgrammatic(this.effectiveTotal());
    } else {
      this.setCashProgrammatic(0);
    }
    // In the stepped layout, picking a method advances to the Monto sub-step,
    // unless the caller preselects a default (advance:false keeps Método visible).
    if (advance && this.layout() === 'stepped') this.subStep.set(this.montoIndex());
  }

  isSelected(method: PaymentMethod): boolean {
    return this.selectedMethod()?.id === method.id;
  }

  isManual(method: PaymentMethod): boolean {
    return typeof method.id === 'string' && method.id.startsWith('manual:');
  }

  // ── Multi-tender legs (public API for the legs UI) ───────────────────────
  /**
   * Enter/exit split mode. Entering seeds leg 1 with the live total (cash
   * preferred, received pre-filled); exiting discards the legs. Ignored unless
   * the consumer passed `allowMultiTender`.
   */
  setMultiEnabled(on: boolean): void {
    if (on && !this.config().allowMultiTender) return;
    if (on === this.multiEnabled()) return;
    this.multiEnabled.set(on);
    this.manuallyEditedLegs.set(false);
    this.resyncLegOneAfterAdd = false;
    this.wompiSlice.set(null);
    if (on) this.seedFirstLeg();
    else {
      this.legsForm.clear();
      this.lastAppliedTipToLegs = 0;
      this.legOneSyncedCents = null;
    }
  }

  /** Append a leg pre-filled with the remaining balance (no-op at the cap). */
  addLeg(preferred?: PaymentMethod): void {
    if (!this.multiEnabled()) return;
    if (this.legsForm.length >= this.maxMultiLegs) return;
    const options = this.directMethods();
    if (options.length === 0) return;
    const method = preferred ?? options[0];
    const rowId = this.methodRowId(method);
    if (rowId == null) return;
    const amount = this.creditAbono()
      ? Math.max(0, (this.toCents(this.abonoSeed()) - this.toCents(this.legsTotal())) / 100)
      : Math.max(0, this.remaining());
    // QUI-576 (P3-5) — 1 → 2 tramos con el tramo 1 sin editar: el effect lo
    // resincroniza si el total cambia por el número de tramos. Solo cambia
    // cuando el tramo 1 era un método no directo (Wallet, Wompi o contra
    // entrega: un solo tramo así cobra el bruto, dos tramos cobran el neto).
    // Con un tramo 1 directo el total no cambia y la bandera no se arma, así
    // un cambio posterior del total (p. ej. la propina) no reescribe el tramo 1.
    this.resyncLegOneAfterAdd =
      this.legsForm.length === 1 &&
      !this.manuallyEditedLegs() &&
      this.isNonDirectLegMethod(this.legMethod(0));
    this.legsForm.push(
      this.createLegGroup({
        storePaymentMethodId: rowId,
        amount,
        amountReceived: method.type === PaymentMethodType.CASH ? amount : null,
      }),
    );
  }

  /** Index of the leg that uses `method` (catalog row id), or -1. */
  legIndexForMethod(method: PaymentMethod): number {
    const rowId = this.methodRowId(method);
    if (rowId == null) return -1;
    return this.legs().findIndex((l) => l.storePaymentMethodId === rowId);
  }

  /** `pos-flat` multi: a method can be a leg (direct methods with a row id). */
  isLegCapable(method: PaymentMethod): boolean {
    if (this.methodRowId(method) == null) return false;
    return (
      this.legIndexForMethod(method) >= 0 ||
      this.directMethods().some((m) => this.methodRowId(m) === this.methodRowId(method))
    );
  }

  /**
   * `pos-flat` multi: tapping a method adds its leg (prefilled with the
   * remaining amount) or removes it. The last remaining leg stays (switch to
   * "Pago único" instead); the cap is {@link maxMultiLegs}.
   */
  toggleLegMethod(method: PaymentMethod): void {
    if (!this.multiEnabled()) return;
    const idx = this.legIndexForMethod(method);
    if (idx >= 0) {
      this.removeLeg(idx);
      return;
    }
    this.addLeg(method);
  }

  /** Drop leg `index`. The last leg cannot be removed (toggle multi off). */
  removeLeg(index: number): void {
    if (!this.multiEnabled()) return;
    if (this.legsForm.length <= 1) return;
    if (index < 0 || index >= this.legsForm.length) return;
    this.resyncLegOneAfterAdd = false;
    // Los campos de Wompi solo se vuelven a montar si se quita su tramo o uno
    // anterior: ahí se borran sus datos. Si no, siguen en pantalla y valen.
    const wompiIndex = this.legs().findIndex((leg) => leg.methodType === PaymentMethodType.WOMPI);
    if (wompiIndex >= index) this.wompiSlice.set(null);
    this.legsForm.removeAt(index);
  }

  /** Group accessor for `[formGroup]` binding in the legs UI. */
  legGroup(index: number): FormGroup<MultiLegFormControls> | null {
    return this.legGroupOrNull(index);
  }

  /** Catalog method behind leg `index` (null when unresolved). */
  legMethod(index: number): PaymentMethod | null {
    const group = this.legGroupOrNull(index);
    if (!group) return null;
    return this.legMethodById(group.controls.storePaymentMethodId.value);
  }

  /**
   * QUI-576 — método no directo (Wallet, Wompi o contra entrega). Como tramo
   * único cobra el bruto; misma regla que `resolvePosWithholdingToCollect`.
   */
  private isNonDirectLegMethod(method: PaymentMethod | null): boolean {
    if (!method) return false;
    return (
      method.type === PaymentMethodType.WALLET ||
      method.type === PaymentMethodType.WOMPI ||
      method.type === PaymentMethodType.CASH_ON_DELIVERY ||
      method.processingMode === 'ON_DELIVERY'
    );
  }

  /**
   * Method options for the leg-`index` picker: {@link directMethods} plus the
   * leg's own method when cash-exclusion would hide it.
   */
  directMethodsForLeg(index: number): PaymentMethod[] {
    const ownId = this.legGroupOrNull(index)?.controls.storePaymentMethodId.value;
    const others = this.legs().filter((_, i) => i !== index);
    return this.resolvedMethods().filter((m) => this.canBeLeg(m, others, ownId));
  }

  /**
   * Switch the method of leg `index`. Amount is kept; received/reference/bank
   * account reset (same contract as {@link selectMethod}); switching TO cash
   * pre-fills received with the leg amount.
   */
  setLegMethod(index: number, method: PaymentMethod): void {
    const group = this.legGroupOrNull(index);
    if (!group) return;
    const rowId = this.methodRowId(method);
    if (rowId == null) return;
    if (this.legMethod(index)?.type === PaymentMethodType.WOMPI) this.wompiSlice.set(null);
    const amount = group.controls.amount.value;
    group.setValue({
      storePaymentMethodId: rowId,
      amount,
      amountReceived: method.type === PaymentMethodType.CASH ? amount : null,
      reference: '',
      bankAccountId: null,
      // B15(1) — nuevo método, nuevo tramo: el recibido vuelve a seguir al
      // monto hasta que el cajero lo edite otra vez.
      receivedEdited: false,
    });
  }

  /**
   * Write the leg amount (clamped at zero; negatives never validate).
   *
   * B15(1) — un tramo en efectivo nace con `amountReceived = amount`
   * (efectivo exacto). Si el cajero luego BAJA el monto del tramo (p. ej.
   * $100k → $40k al sumar una tarjeta de $60k) sin haber tocado el recibido
   * a mano, el recibido debe seguir bajando con él — si no, el recibido
   * viejo ($100k) queda fijo y el backend calcula un vuelto de $60k que
   * nunca existió. Si el cajero SÍ editó el recibido a mano y éste terminó
   * por debajo del nuevo monto (recibido insuficiente), se sube al monto
   * (nunca se baja uno editado a mano: sería inventar vuelto en la otra
   * dirección).
   *
   * Lo que el cajero ESCRIBE en el campo no pasa por aquí: lo sigue
   * {@link createLegGroup}, que nunca toca un recibido digitado.
   */
  setLegAmount(index: number, amount: number): void {
    const group = this.legGroupOrNull(index);
    if (!group) return;
    const clamped = Math.max(0, Number(amount) || 0);
    group.controls.amount.setValue(clamped);
    const method = this.legMethod(index);
    if (method?.type === PaymentMethodType.CASH) {
      // Sin recibido digitado, {@link createLegGroup} ya lo igualó al monto.
      if ((group.controls.amountReceived.value ?? 0) < clamped) {
        group.controls.amountReceived.setValue(clamped);
      }
    }
  }

  /** Write the cash tendered on leg `index` (cash legs only, clamped at zero). */
  setLegReceived(index: number, amount: number): void {
    const group = this.legGroupOrNull(index);
    if (!group) return;
    group.controls.amountReceived.setValue(Math.max(0, Number(amount) || 0));
    // B15(1) — a partir de aquí el recibido lo gobierna el cajero, no
    // `setLegAmount`; ver su doc para el porqué.
    group.controls.receivedEdited.setValue(true);
  }

  /** Write the manual reference of leg `index` (trimmed on read). */
  setLegReference(index: number, reference: string): void {
    const group = this.legGroupOrNull(index);
    if (!group) return;
    group.controls.reference.setValue(String(reference ?? ''));
  }

  /**
   * Pick the destination bank account of leg `index` by stable key (same
   * semantics as {@link onBankAccountSelect}). Only real-FK accounts are
   * eligible as legs (see {@link legBankAccounts}); legacy entries resolve to
   * null and keep the gate closed.
   */
  setLegBankAccount(index: number, key: string | null): void {
    const group = this.legGroupOrNull(index);
    if (!group) return;
    const match = key == null ? undefined : this.legBankAccounts(index).find((a) => a.key === key);
    group.controls.bankAccountId.setValue(match?.id ?? null);
  }

  /**
   * Destination accounts eligible for leg `index`: the leg method's
   * `custom_config.accounts` restricted to entries with a real FK. Legs cannot
   * carry the legacy key-only shape (`PaymentLeg` has no key field), so legacy
   * accounts are not offered in multi.
   */
  legBankAccounts(index: number): BankAccountSelectOption[] {
    const method = this.legMethod(index);
    if (!method || method.type !== PaymentMethodType.BANK_TRANSFER) return [];
    return this.bankAccountsFor(method).filter((a) => a.id != null);
  }

  /**
   * True when the leg shows a reference field: methods that require one and
   * Datáfono, whose approval code is optional (R6, same rule as single mode).
   */
  legNeedsReference(leg: PaymentLeg): boolean {
    if (!this.config().allowReference) return false;
    // Igual que en un solo método: Wompi no pide referencia.
    if (leg.methodType === PaymentMethodType.WOMPI) return false;
    if (acceptsOptionalReferenceFor(leg.methodType)) return true;
    const method = this.legMethodById(leg.storePaymentMethodId);
    if (method) return method.requiresReference ?? requiresReferenceFor(leg.methodType);
    return requiresReferenceFor(leg.methodType);
  }

  /** The leg's reference may stay empty (POS context or Datáfono). */
  private legReferenceOptional(leg: PaymentLeg): boolean {
    return this.referenceOptional() || acceptsOptionalReferenceFor(leg.methodType);
  }

  /** Reference input label for the leg (method override or canonical label). */
  legReferenceLabel(leg: PaymentLeg): string {
    const method = this.legMethodById(leg.storePaymentMethodId);
    const label = method?.referenceLabel || resolveReferenceLabel(leg.methodType);
    return acceptsOptionalReferenceFor(leg.methodType) ? `${label} (opcional)` : label;
  }

  /** Change owed back on the leg (cash legs only, otherwise zero). */
  legChange(leg: PaymentLeg): number {
    if (leg.methodType !== PaymentMethodType.CASH) return 0;
    return Math.max(0, (Number(leg.amountReceived) || 0) - (Number(leg.amount) || 0));
  }

  /**
   * QUI-728 — extrae las cuentas bancarias del `custom_config.accounts` del
   * método. El método `bank_transfer` (shape nuevo `{ accounts: [...] }`) trae
   * su propia lista; si el método no expone `original` o el shape es legacy,
   * devuelve [].
   */
  bankAccountsFor(method: PaymentMethod | null): BankAccountSelectOption[] {
    const cfg = (method?.original as any)?.custom_config;
    const list = Array.isArray(cfg?.accounts) ? cfg.accounts : [];
    return list
      .filter((a: any) => a && typeof a === 'object')
      .map((raw: any, index: number) => this.normalizeBankAccount(raw, index));
  }

  /**
   * Aplana las TRES formas que conviven en `custom_config.accounts` a una sola
   * opción con `key` estable:
   *
   * 1. `{ bank_account_id, … }` — la forma nueva, con FK real.
   * 2. `{ legacy: { bank_name, account_number, … } }` — la que declara DB-04.
   * 3. `{ bank_name, account_number, legacy: true }` — la que la migración
   *    dejó realmente en producción: objeto PLANO, sin anidar y sin id.
   *
   * La tercera es la que rompía el selector: sin `id`, la opción se pintaba con
   * `value="undefined"`, la selección se coaccionaba a `null` y la compuerta de
   * cobro no abría nunca. Se resuelve aquí, sin migración de datos: una entrada
   * sin FK se cobra igual y el pago aparece en "Pagos sin asignar" (E.2).
   */
  private normalizeBankAccount(raw: any, index: number): BankAccountSelectOption {
    const nested =
      raw.legacy && typeof raw.legacy === 'object' ? raw.legacy : raw;
    const rawId = raw.bank_account_id ?? raw.id ?? nested.bank_account_id ?? nested.id;
    const id = Number(rawId);
    const hasId = Number.isFinite(id) && id > 0;
    return {
      key: hasId ? `id:${id}` : `legacy:${index}`,
      id: hasId ? id : null,
      name: nested.name ?? nested.account_holder ?? null,
      bank_name: nested.bank_name,
      account_number: nested.account_number,
    };
  }

  onBankAccountSelect(event: Event): void {
    const key = (event.target as HTMLSelectElement).value;
    const match = this.selectedBankAccounts().find((a) => a.key === key);
    this.selectedBankAccountKey.set(match ? match.key : null);
    this.selectedBankAccountId.set(match?.id ?? null);
  }

  /** Etiqueta visible de una cuenta; nunca cae en `undefined · undefined`. */
  bankAccountLabel(account: BankAccountSelectOption): string {
    const parts = [account.bank_name, account.account_number, account.name].filter(
      (p): p is string => typeof p === 'string' && p.trim().length > 0,
    );
    return parts.length ? parts.join(' · ') : 'Cuenta bancaria';
  }

  /** Short label for narrow widths (never truncated with an ellipsis). */
  shortLabel(method: PaymentMethod): string {
    switch (method.type) {
      case PaymentMethodType.BANK_TRANSFER:
        return 'Transf.';
      case PaymentMethodType.CARD:
        return 'Datáfono';
      case PaymentMethodType.CASH_ON_DELIVERY:
        return 'Contra ent.';
      case PaymentMethodType.WOMPI:
        return 'Wompi';
      default:
        return method.name;
    }
  }

  /**
   * `pos-flat`: label of the compact tip chip's edit button. Shows the custom
   * amount once one is set; never the expanded-state title.
   */
  readonly tipChipEditLabel = computed<string>(() => {
    const suggested = !!this.tipPolicy()?.suggested;
    const amount = this.tipAmount();
    if (amount > 0 && !this.tipFromSuggested()) {
      return `${suggested ? 'Otro monto' : 'Propina'} · ${this.currencyFormat.format(amount)}`;
    }
    return suggested ? 'Otro monto' : 'Agregar propina';
  });

  /** `pos-flat`: «Quitar» on the tip chip — no tip at all (suggested unchecked). */
  clearTip(): void {
    this.suggestedTipAccepted.set(false);
    this.tipExpanded.set(false);
    this.tipControl.setValue(0);
  }

  /** `pos-flat`: «Listo» / Enter closes the inline tip editor when the value is valid. */
  confirmTipEdit(): void {
    if (this.tipValidationError()) return;
    this.tipExpanded.set(false);
  }

  /** `pos-flat`: pick the method in single mode, toggle its leg in multi. */
  onFlatMethodTap(method: PaymentMethod): void {
    if (this.multiEnabled()) {
      if (this.isLegCapable(method)) this.toggleLegMethod(method);
      return;
    }
    this.selectMethod(method, { advance: false });
  }

  /** A method card is "on" in `pos-flat` (selected, or has a leg in multi). */
  isFlatMethodOn(method: PaymentMethod): boolean {
    return this.multiEnabled() ? this.legIndexForMethod(method) >= 0 : this.isSelected(method);
  }

  /** Multi mode: methods that cannot be a leg (Wompi, contra entrega…) are disabled. */
  isFlatMethodDisabled(method: PaymentMethod): boolean {
    return this.multiEnabled() && !this.isLegCapable(method);
  }

  iconFor(method: PaymentMethod): IconName {
    return (method.icon as IconName) || (resolvePaymentIcon(String(method.type)) as IconName);
  }

  formatInstallmentDate(rawDate?: string | Date | null): string {
    if (!rawDate) return '';
    try {
      const d = new Date(rawDate);
      if (isNaN(d.getTime())) return '';
      return d.toLocaleDateString('es-CO', {
        timeZone: 'UTC',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      });
    } catch {
      return '';
    }
  }

  onInstallmentChange(value: string): void {
    const id = Number(value);
    const valid = Number.isFinite(id) && id > 0;
    this.selectedInstallmentId.set(valid ? id : null);
    // Preserve the legacy abono UX: picking an installment pre-fills the amount
    // with that installment's outstanding balance (operator may still override).
    if (valid && this.config().allowAmountOverride) {
      const inst = (this.installments() ?? []).find(
        (i: any) => Number(i?.id ?? i?.installment_id) === id,
      );
      const bal = inst ? Number(inst.remaining_balance ?? inst.amount ?? 0) : 0;
      if (bal > 0) {
        this.amountOverrideControl.setValue(bal);
      }
    } else if (!valid && this.config().allowAmountOverride) {
      this.amountOverrideControl.setValue(null);
    }
    // Abono por tramos aún sin repartir: el único tramo sigue a la cuota elegida.
    if (this.isAbonoMulti() && this.legsForm.length === 1 && !this.manuallyEditedLegs()) {
      this.writeLegOneProgrammatic(this.abonoSeed());
    }
  }

  // ── Keypad / quick cash ──────────────────────────────────────────────────
  appendDigit(digit: number): void {
    const current = this.cashReceivedControl.value || 0;
    const next = parseFloat(`${current}${digit}`);
    this.cashReceivedControl.setValue(Number.isFinite(next) ? next : 0);
  }

  backspace(): void {
    const current = this.cashReceivedControl.value;
    if (!current) return;
    const str = current.toString();
    this.cashReceivedControl.setValue(str.length <= 1 ? 0 : parseFloat(str.slice(0, -1)) || 0);
  }

  clearCash(): void {
    this.cashReceivedControl.setValue(0);
  }

  setCash(amount: number): void {
    this.cashReceivedControl.setValue(amount);
  }

  setFullAmount(): void {
    this.cashReceivedControl.setValue(this.effectiveTotal());
  }

  // ── Internals ────────────────────────────────────────────────────────────
  // ── Multi-tender internals (5a2) ─────────────────────────────────────────
  /** Numeric `store_payment_method` row id, or null when the id is not an FK. */
  private methodRowId(method: PaymentMethod): number | null {
    const id = Number(method.id);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  /** Catalog method behind a leg row id (null when it no longer resolves). */
  private legMethodById(storePaymentMethodId: number): PaymentMethod | null {
    return (
      this.resolvedMethods().find((m) => this.methodRowId(m) === storePaymentMethodId) ?? null
    );
  }

  /** Leg group at `index`, or null when out of range. */
  private legGroupOrNull(index: number): FormGroup<MultiLegFormControls> | null {
    if (index < 0 || index >= this.legsForm.length) return null;
    return this.legsForm.controls[index];
  }

  private toCents(value: number): number {
    return Math.round((Number(value) || 0) * 100);
  }

  private createLegGroup(seed: {
    storePaymentMethodId: number;
    amount: number;
    amountReceived?: number | null;
    receivedEdited?: boolean;
  }): FormGroup<MultiLegFormControls> {
    const group = new FormGroup<MultiLegFormControls>({
      storePaymentMethodId: new FormControl(seed.storePaymentMethodId, { nonNullable: true }),
      amount: new FormControl(seed.amount, { nonNullable: true }),
      amountReceived: new FormControl<number | null>(seed.amountReceived ?? null),
      reference: new FormControl('', { nonNullable: true }),
      bankAccountId: new FormControl<number | null>(null),
      receivedEdited: new FormControl(seed.receivedEdited ?? false, { nonNullable: true }),
    });
    const { storePaymentMethodId, amount, amountReceived, receivedEdited } = group.controls;
    // Los campos escriben directo en el formulario: el recibido del efectivo
    // sigue al monto escrito mientras el cajero no haya digitado otro. Uno
    // digitado nunca se toca aquí (si queda corto, la pantalla dice cuánto falta).
    let following = false;
    amount.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((value) => {
      if (receivedEdited.value) return;
      if (this.legMethodById(storePaymentMethodId.value)?.type !== PaymentMethodType.CASH) return;
      following = true;
      amountReceived.setValue(Math.max(0, Number(value) || 0));
      following = false;
    });
    amountReceived.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      if (!following) receivedEdited.setValue(true);
    });
    return group;
  }

  /** Abono a repartir: lo sugerido (cuota o monto digitado) sin pasar del saldo. */
  private abonoSeed(): number {
    return Math.min(this.abonoTarget(), this.remainingBalance() ?? this.amount());
  }

  /** Seed leg 1 with the live total (cash preferred, received pre-filled). */
  private seedFirstLeg(): void {
    if (this.legsForm.length > 0) return;
    const methods = this.directMethods();
    if (methods.length === 0) return;
    const first = methods[0];
    const method = methods.find((m) => m.type === PaymentMethodType.CASH) ?? first;
    const rowId = this.methodRowId(method);
    if (rowId == null) return;
    const total = this.creditAbono() ? this.abonoSeed() : this.effectiveTotal();
    // El total sembrado ya incluye la propina vigente.
    this.lastAppliedTipToLegs = this.tipDelta();
    this.suppressLegEdit = true;
    try {
      this.legsForm.push(
        this.createLegGroup({
          storePaymentMethodId: rowId,
          amount: total,
          amountReceived: method.type === PaymentMethodType.CASH ? total : null,
        }),
      );
    } finally {
      this.suppressLegEdit = false;
      this.legOneSyncedCents = this.toCents(total);
    }
  }

  /** QUI-576 (P2-1) — escribe el tramo 1 sin marcarlo como edición manual. */
  private writeLegOneProgrammatic(total: number): void {
    this.suppressLegEdit = true;
    try {
      this.setLegAmount(0, total);
    } finally {
      this.suppressLegEdit = false;
      this.legOneSyncedCents = this.toCents(total);
    }
  }

  /** Map one form row to its `PaymentLeg` (method resolved, change derived). */
  private toPaymentLeg(row: MultiLegRowValue): PaymentLeg {
    const storePaymentMethodId = Number(row.storePaymentMethodId) || 0;
    const method = this.legMethodById(storePaymentMethodId);
    const leg: PaymentLeg = {
      storePaymentMethodId,
      methodType: method ? String(method.type) : '',
      amount: Number(row.amount) || 0,
      amountReceived: row.amountReceived ?? undefined,
      reference: (row.reference || '').trim() || undefined,
      bankAccountId: row.bankAccountId ?? undefined,
      method: { label: method?.name },
    };
    if (leg.methodType === PaymentMethodType.CASH) leg.change = this.legChange(leg);
    return leg;
  }

  /** Per-leg validity: positive amount, known method, cash/reference/account. */
  private isLegValid(leg: PaymentLeg): boolean {
    if (!(leg.amount > 0)) return false;
    if (!leg.methodType) return false;
    if (!(leg.storePaymentMethodId > 0)) return false;
    if (leg.methodType === PaymentMethodType.CASH && (leg.amountReceived ?? 0) < leg.amount) {
      return false;
    }
    if (leg.methodType === PaymentMethodType.BANK_TRANSFER && leg.bankAccountId == null) {
      return false;
    }
    if (this.legNeedsReference(leg) && !this.legReferenceOptional(leg) && !leg.reference?.trim()) return false;
    return true;
  }

  /** Synthetic echo when a leg method no longer resolves against the catalog. */
  private syntheticLegMethod(leg: PaymentLeg): PaymentMethod {
    return {
      id: String(leg.storePaymentMethodId),
      type: leg.methodType,
      name: leg.method?.label ?? leg.methodType,
      icon: resolvePaymentIcon(leg.methodType),
      enabled: true,
    };
  }

  /**
   * Resuelve el PRIMER dato faltante del cobro, en orden de prioridad, para que
   * el operador sepa qué corregir. Espeja las guardas de {@link evaluateGate}: si
   * el gate está cerrado, alguna rama de aquí debe nombrar el motivo.
   */
  private getFirstValidationError(): PaymentValidationError | null {
    // Cobro en curso: el gate está cerrado a propósito, no falta ningún dato.
    if (this.isProcessing()) return null;

    // QUI-1160: sin nada que cobrar solo puede faltar el cliente obligatorio.
    if (this.noChargeActive()) {
      return this.config().requireCustomer && !this.customer()
        ? { section: 'customer', message: 'Selecciona un cliente para continuar', requestCustomer: true }
        : null;
    }

    if (this.mode() === 'credito') {
      // Crédito no elige método; el plan se DERIVA del cliente, así que el
      // cliente es el primer faltante posible.
      if (!this.customer()) {
        return {
          section: 'customer',
          message: 'Selecciona un cliente para este método',
          requestCustomer: true,
        };
      }
      if (this.effectiveBase() <= 0) {
        return { section: null, message: 'El monto a financiar debe ser mayor a cero' };
      }
      if (this.creditTerms() == null) {
        return { section: 'credit', message: 'Completa el plan de crédito' };
      }
      return this.unnamedGateError();
    }

    const tipError = this.tipValidationError();
    if (tipError) return { section: 'tip', message: tipError };

    // 5a2 — multi-tender contado. Section contract for the legs UI: 'method'
    // highlights the legs block (sum/empty problems), 'cash' a cash-leg
    // tender shortfall, 'reference' a missing reference/bank account.
    if (this.multiEnabled()) {
      const legs = this.legs();
      if (legs.length === 0) {
        return { section: 'method', message: 'Agrega un método de pago' };
      }
      const remainder = this.remaining();
      if (remainder > 0 && !this.creditAbono()) {
        return { section: 'method', message: `Falta ${this.currencyFormat.format(remainder)}` };
      }
      if (remainder < 0) {
        const excess = this.currencyFormat.format(-remainder);
        return {
          section: 'method',
          message: this.creditAbono()
            ? `Los métodos superan el saldo pendiente en ${excess}`
            : `Sobra ${excess}`,
        };
      }
      if (legs.some((l) => !(l.amount > 0))) {
        return { section: 'method', message: 'Cada tramo debe ser mayor a cero' };
      }
      if (legs.some((l) => !l.methodType)) {
        return { section: 'method', message: 'Un tramo tiene un método no disponible' };
      }
      if (legs.filter((l) => l.methodType === PaymentMethodType.CASH).length > 1) {
        return { section: 'method', message: 'El efectivo solo puede usarse en un tramo' };
      }
      if (this.hasWalletLeg() && !this.customer()) {
        return { section: 'customer', message: 'Selecciona un cliente para usar Wallet', requestCustomer: true };
      }
      if (this.hasWalletLeg() && !this.walletInfo()) {
        return { section: 'method', message: 'Consultando saldo Wallet del cliente' };
      }
      if (!this.multiWalletSufficient()) {
        return { section: 'method', message: 'El saldo Wallet no cubre los tramos asignados a Wallet' };
      }
      if (this.hasWompiLeg() && this.wompiSlice() == null) {
        return { section: 'method', message: 'Completa los datos del pago con Wompi' };
      }
      const shortCash = legs.find(
        (l) => l.methodType === PaymentMethodType.CASH && (l.amountReceived ?? 0) < l.amount,
      );
      if (shortCash) {
        return { section: 'cash', message: 'El efectivo recibido no cubre el tramo' };
      }
      for (const [i, leg] of legs.entries()) {
        if (leg.methodType !== PaymentMethodType.BANK_TRANSFER) continue;
        if (this.legBankAccounts(i).length === 0) {
          return {
            section: 'reference',
            message: 'Sin cuentas configuradas. Contacta al administrador.',
          };
        }
        if (leg.bankAccountId == null) {
          return {
            section: 'reference',
            message: 'Selecciona la cuenta bancaria de destino.',
          };
        }
      }
      // Same rule as `isLegValid`: the message never names an optional reference.
      if (legs.some((l) => this.legNeedsReference(l) && !this.legReferenceOptional(l) && !l.reference?.trim())) {
        return { section: 'reference', message: 'Ingresa la referencia del pago' };
      }
      if (this.config().requireCustomer && !this.customer()) {
        return { section: 'customer', message: 'Selecciona un cliente para completar la venta' };
      }
      return this.unnamedGateError();
    }

    if (!this.selectedMethod()) {
      return { section: 'method', message: 'Elige un método de pago' };
    }

    if (this.isCashInsufficient()) {
      return { section: 'cash', message: 'El efectivo recibido no cubre el total' };
    }

    // QUI-728 — destado vacío del cajero: método habilitado pero sin cuentas
    // configuradas. Nunca un `<select>` vacío sin explicación.
    if (this.isBankTransferSelected()) {
      if (this.selectedBankAccounts().length === 0) {
        return {
          section: 'reference',
          message: 'Sin cuentas configuradas. Contacta al administrador.',
        };
      }
      if (this.selectedBankAccountKey() == null) {
        return {
          section: 'reference',
          message: 'Selecciona la cuenta bancaria de destino.',
        };
      }
    }

    if (this.referenceRequired() && this.referenceValue().trim().length < 1) {
      return { section: 'reference', message: 'Ingresa la referencia del pago' };
    }

    if (this.isWalletSelected()) {
      if (!this.customer()) {
        return {
          section: 'customer',
          message: 'Selecciona un cliente para este método',
          requestCustomer: true,
        };
      }
      if (!this.walletSufficient()) {
        return { section: null, message: 'El saldo de la wallet no cubre el total' };
      }
    }

    if (this.isWompiSelected() && this.wompiSlice() == null) {
      return { section: null, message: 'Completa los datos del pago con Wompi' };
    }

    // Cliente exigido por configuración (ventas anónimas deshabilitadas). Se
    // nombra el dato pero NO se emite requestCustomer: aquí el dueño de la
    // captura es el paso Cliente del flujo, y forzar el modal desde el collector
    // competiría con esa navegación.
    if (this.config().requireCustomer && !this.customer()) {
      return { section: 'customer', message: 'Selecciona un cliente para completar la venta' };
    }

    return this.unnamedGateError();
  }

  /**
   * Red de seguridad: el gate sigue cerrado por un motivo que ninguna rama
   * anterior nombró. Se dice algo genérico antes que dejar el CTA mudo.
   */
  private unnamedGateError(): PaymentValidationError | null {
    if (this.canSubmit()) return null;
    return { section: null, message: 'Revisa los datos del pago para continuar' };
  }

  /** Write the cash control programmatically without flagging a manual edit. */
  private setCashProgrammatic(value: number): void {
    this.suppressCashEdit.set(true);
    this.cashReceivedControl.setValue(value);
    this.suppressCashEdit.set(false);
  }

  private resetState(): void {
    // Un cambio de contexto invalida el destello: nunca debe sobrevivir al reset.
    if (this.flashTimeout) clearTimeout(this.flashTimeout);
    this.flashSection.set(null);
    this.flashMessage.set('');
    this.selectedMethod.set(null);
    this.preferredCreditType.set('installments');
    // 5a2 — salir del modo multi y destruir sus controles (fuera del contexto
    // reactivo: resetState corre dentro de untracked).
    this.multiEnabled.set(false);
    this.legsForm.clear();
    this.lastAppliedTipToLegs = 0;
    this.manuallyEditedLegs.set(false);
    this.resyncLegOneAfterAdd = false;
    this.legOneSyncedCents = null;
    this.suggestedTipAccepted.set(false);
    this.priorTipRemoved.set(false);
    this.subStep.set(0);
    this.amountCollapsed.set(false);
    this.manuallyEditedCash.set(false);
    // Seed the mode from `initialMode`, but only respect a 'credito' seed when
    // credit is actually enabled; otherwise fall back to 'contado'.
    const seedCredit = this.initialMode() === 'credito' && this.config().allowCredit;
    this.mode.set(seedCredit ? 'credito' : 'contado');
    this.wompiSlice.set(null);
    this.creditTerms.set(null);
    this.setCashProgrammatic(0);
    this.tipControl.setValue(0);
    // T1 — resetear los metadatos de propina junto con el monto.
    // Si no, un cambio de contexto dejaba `tipType` y `tipWaiterId`
    // colgados del cobro anterior y el siguiente submit los enviaba
    // al backend sin que el operador los hubiera pedido.
    this.tipType.set('fixed');
    this.tipExpanded.set(false);
    this.tipWaiterId.set(null);
    this.amountOverrideControl.setValue(null);
    this.referenceControl.setValue('');
    // QUI-728 — limpiar el estado de cuenta bancaria al resetear el collector.
    this.selectedBankAccountKey.set(null);
    this.selectedBankAccountId.set(null);
    this.bankAccounts.set([]);
    const pre = this.preSelectedInstallment();
    const preId = pre == null ? null : Number((pre as any)?.id ?? pre);
    if (preId && preId > 0) {
      this.selectedInstallmentId.set(preId);
      // Match the legacy modal: a pre-selected installment seeds the abono
      // amount with its outstanding balance.
      const preBal = Number(
        (pre as any)?.remaining_balance ?? (pre as any)?.amount ?? 0,
      );
      this.amountOverrideControl.setValue(preBal > 0 ? preBal : null);
    } else {
      this.selectedInstallmentId.set(null);
    }
  }

  /**
   * T1 — escribe la propina en el payload. `tip` es el monto RESUELTO (el %
   * ya aplicado sobre la base); `tipValue` es el valor CRUDO (el % si
   * `tipType='percentage'`, el monto si 'fixed'). El consumidor traduce
   * camelCase → snake_case al DTO.
   */
  private applyTip(out: PaymentSubmit): void {
    if (!this.tipsOn() || !((this.tip() || 0) > 0)) {
      if (this.priorTipRemoved() && this.priorTip() > 0) out.removesPriorTip = true;
      return;
    }
    const tipResolved = this.tipAmount();
    out.tip = tipResolved;
    out.tipType = this.tipType();
    out.tipValue = this.tipType() === 'percentage' ? Number(this.tip()) || 0 : tipResolved;
    const waiter = this.tipWaiterId();
    if (waiter != null) out.tipWaiterId = waiter;
    if (this.tipFromSuggested()) out.tipFromSuggested = true;
  }

  private buildSubmit(): PaymentSubmit {
    const base = this.effectiveBase();
    const customerId = this.customer()?.id ?? null;

    // QUI-1160: a $0 sale finishes without a payment method.
    if (this.noChargeActive()) {
      return {
        storePaymentMethodId: null,
        methodType: 'no_charge',
        amount: 0,
        mode: 'contado',
        customerId,
        method: this.NO_CHARGE_METHOD,
        noCharge: true,
      };
    }

    if (this.mode() === 'credito') {
      return {
        storePaymentMethodId: null,
        methodType: 'credit',
        amount: base,
        mode: 'credito',
        credit: this.creditTerms() ?? undefined,
        installmentId: this.selectedInstallmentId() ?? undefined,
        customerId,
        method: this.selectedMethod() ?? this.CREDIT_METHOD,
      };
    }

    // 5a2 — multi-tender contado.
    if (this.multiEnabled() && this.legs().length > 0) {
      const legs = this.legs();
      if (this.isPartialPayment()) return this.buildPartialSubmit(legs, base, customerId);
      if (legs.length === 1) {
        // Un tramo: payload clásico, sin `legs` (valor por valor idéntico al
        // que emitiría la rama single para el mismo método).
        return this.buildSingleLegSubmit(
          legs[0],
          this.creditAbono() ? legs[0].amount : base,
          customerId,
        );
      }
      const first = legs[0];
      const cashLeg = legs.find((l) => l.methodType === PaymentMethodType.CASH);
      const out: PaymentSubmit = {
        storePaymentMethodId: first.storePaymentMethodId,
        methodType: first.methodType,
        amount: this.chargeTotal(),
        mode: 'contado',
        customerId,
        method: this.legMethodById(first.storePaymentMethodId) ?? this.syntheticLegMethod(first),
        legs,
      };
      // Compat: recibido/vuelto del tramo en efectivo a nivel escalar.
      if (cashLeg) {
        out.amountReceived = cashLeg.amountReceived ?? 0;
        out.change = cashLeg.change ?? 0;
      }
      if (this.hasWompiLeg() && this.wompiSlice()) out.wompi = this.wompiSlice()!;
      this.applyTip(out);
      if (this.selectedInstallmentId() != null) out.installmentId = this.selectedInstallmentId()!;
      return out;
    }

    const method = this.selectedMethod()!;
    if (this.isPartialPayment() && this.amountEditable()) {
      const paid = this.paidAmount();
      const leg: PaymentLeg = {
        storePaymentMethodId: Number(method.id) || 0,
        methodType: String(method.type),
        amount: paid,
        method: { label: method.name },
      };
      if (method.type === PaymentMethodType.CASH) {
        leg.amountReceived = paid;
        leg.change = 0;
      }
      const ref = this.referenceValue().trim();
      if (this.needsReference() && ref) leg.reference = ref;
      if (method.type === PaymentMethodType.BANK_TRANSFER) {
        leg.bankAccountId = this.selectedBankAccountId() ?? undefined;
      }
      return this.buildPartialSubmit([leg], base, customerId);
    }
    const manual = this.isManual(method);
    const out: PaymentSubmit = {
      storePaymentMethodId: manual ? null : Number(method.id) || null,
      methodType: method.type,
      amount: base,
      mode: 'contado',
      customerId,
      method,
    };

    this.applyTip(out);
    if (method.type === PaymentMethodType.CASH) {
      out.amountReceived = this.cashReceived() || 0;
      out.change = this.change();
    }
    if (this.needsReference()) {
      const ref = this.referenceValue().trim();
      // An optional reference (POS, Datáfono) is simply not sent when empty.
      if (ref || this.referenceRequired()) out.reference = ref;
    }
    // QUI-728 — cuenta bancaria de destino (bank_transfer). El padre lo traduce
    // a `CreatePosPaymentDto.bank_account_id` / `CreatePaymentDto.bank_account_id`.
    if (method.type === PaymentMethodType.BANK_TRANSFER) {
      // Solo viaja cuando hay FK real. Una cuenta legado (sin fila en
      // `bank_accounts`) se cobra igual y el pago queda sin asignar: mandar un
      // id inventado lo rechazaría el gateway con ERR-04.
      out.bankAccountId = this.selectedBankAccountId() ?? undefined;
    }
    if (method.type === PaymentMethodType.WOMPI && this.wompiSlice()) {
      out.wompi = this.wompiSlice()!;
    }
    if (this.selectedInstallmentId() != null) out.installmentId = this.selectedInstallmentId()!;

    return out;
  }

  /**
   * Abono: the submit carries `partial: true`, the amount collected now
   * (`paidAmount`) and the legs that add up to it, so the parent can send
   * `is_partial_payment` with `payments[]` for a contado sale.
   */
  private buildPartialSubmit(
    legs: PaymentLeg[],
    base: number,
    customerId: number | string | null,
  ): PaymentSubmit {
    const first = legs[0];
    const out: PaymentSubmit = {
      storePaymentMethodId: first.storePaymentMethodId,
      methodType: first.methodType,
      amount: base,
      mode: 'contado',
      customerId,
      method: this.legMethodById(first.storePaymentMethodId) ?? this.syntheticLegMethod(first),
      legs,
      partial: true,
      paidAmount: legs.reduce((sum, l) => sum + (Number(l.amount) || 0), 0),
    };
    this.applyTip(out);
    return out;
  }

  /**
   * 5a2 — payload clásico reconstruido desde un tramo único. Valor por valor
   * idéntico al que emite la rama single para el mismo método (monto = base,
   * propina separada, sin `legs`).
   */
  private buildSingleLegSubmit(
    leg: PaymentLeg,
    base: number,
    customerId: number | string | null,
  ): PaymentSubmit {
    const method = this.legMethodById(leg.storePaymentMethodId) ?? this.syntheticLegMethod(leg);
    const out: PaymentSubmit = {
      storePaymentMethodId: leg.storePaymentMethodId,
      methodType: leg.methodType,
      amount: base,
      mode: 'contado',
      customerId,
      method,
    };
    this.applyTip(out);
    if (leg.methodType === PaymentMethodType.CASH) {
      out.amountReceived = leg.amountReceived ?? 0;
      out.change = leg.change ?? 0;
    }
    if (this.legNeedsReference(leg)) {
      if (leg.reference || !this.legReferenceOptional(leg)) out.reference = leg.reference ?? '';
    }
    if (leg.methodType === PaymentMethodType.BANK_TRANSFER) {
      out.bankAccountId = leg.bankAccountId ?? undefined;
    }
    if (leg.methodType === PaymentMethodType.WOMPI && this.wompiSlice()) {
      out.wompi = this.wompiSlice()!;
    }
    if (this.selectedInstallmentId() != null) out.installmentId = this.selectedInstallmentId()!;
    return out;
  }
}
