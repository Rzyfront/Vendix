/**
 * Public contract for the reusable `app-payment-collector` (Vendix Phase 3).
 *
 * The collector is a HEADLESS, capability-driven charge widget. It renders a
 * method grid + the details each method needs (cash/keypad, reference, tip,
 * wallet, Wompi sub-methods, credit terms) and emits ONE normalized
 * {@link PaymentSubmit} superset that the parent (Phase 4) translates into the
 * domain DTO of each consumer (POS `PayOrderDto`, table `TablePaymentSubmit`,
 * membership `RenewMembershipDto`, AR/AP, …).
 *
 * It intentionally does NOT talk to any charging backend: wallet balance and
 * Wompi processing are the PARENT's responsibility (see `walletLookup` output
 * and the `wompi` slice of the DTO). The only network the collector may do on
 * its own is loading the store's method catalog (`autoLoad`) and, inside the
 * Wompi sub-component, the PSE bank list — both read-only catalog reads.
 */
import type { PaymentMethod, PaymentMethodType } from '../../models/payment-method.model';
import type { WompiSubMethod } from '../../services/wompi.service';

/**
 * Where the collector is used. Drives the sane per-flag defaults in
 * {@link DEFAULT_CONFIG_BY_CONTEXT}. `ar`/`ap` are reserved for the future
 * accounts-receivable / accounts-payable manual-method flows.
 */
export type PaymentContext =
  | 'generic'
  | 'pos'
  | 'ecommerce'
  | 'membership'
  | 'table'
  | 'order'
  | 'ar'
  | 'ap';

/** Contado (single charge) vs credito (installment plan creation). */
export type PaymentMode = 'contado' | 'credito';

/**
 * Presentational layout for the collector. Not a capability (kept out of
 * {@link PaymentCollectorConfig}): it only changes how the same headless
 * behaviour is rendered.
 *  - `flat`    : the classic single-scroll stack (default; unchanged).
 *  - `stepped` : an opt-in vertical sub-wizard (mode → method → amount) with
 *    collapse-on-select panels and the touch keypad docked to the right.
 *  - `columns` : contado in one view. Total + methods on the left, tip + payment
 *    data on the right; a single column below 768px. No credit mode.
 */
export type PaymentCollectorLayout = 'flat' | 'stepped' | 'columns';

/**
 * Visual variant. `default` keeps each context's current rendering;
 * `pos-flat` is the POS single-section cobro (see the component docs).
 */
export type PaymentCollectorVariant = 'default' | 'pos-flat';

/** Credit terms produced by `app-payment-credit-fields`. */
export interface CreditTerms {
  /**
   * Credit shape:
   *  - `installments`: financed with an explicit cuota schedule (count,
   *    frequency, first date, interest). The parent creates the plan via
   *    `processCreditSaleWithTerms(...)`.
   *  - `free`: fiado libre — an open debt with NO cuota schedule. The parent
   *    also sends it through `processCreditSaleWithTerms(..., 'free')` so the
   *    initial payment travels (QUI-1159); the installment-specific fields
   *    below are ignored by the backend.
   */
  type: 'installments' | 'free';
  numInstallments: number;
  frequency: 'weekly' | 'biweekly' | 'monthly';
  firstInstallmentDate: string;
  interestRate: number;
  interestType: 'simple' | 'compound';
  initialPayment: number;
  initialPaymentMethodId?: number;
  /**
   * QUI-1159 — `bank_accounts.id` the customer transferred the initial payment
   * to. Present only when the initial payment method is `bank_transfer`; the
   * terms stay `null` until the cashier picks it.
   */
  initialPaymentBankAccountId?: number;
  /**
   * Optional free-text reference (transfer number, voucher) of the initial
   * payment. Only set in the POS context, for a non-cash initial method.
   */
  initialPaymentReference?: string;
}

/** Wompi slice produced by `app-payment-wompi-fields`. `payload` is the raw
 *  provider-specific body (NEQUI phone, PSE fields, …) the backend expects. */
export interface WompiSlice {
  subMethod: WompiSubMethod;
  payload: unknown;
}

/**
 * Capability flags. Every flag is an independent boolean so a consumer can
 * turn a single behaviour on/off without touching the others. Each flag maps
 * to a signal input on the component that, when left `undefined`, falls back to
 * the {@link PaymentContext} default.
 */
export interface PaymentCollectorConfig {
  /** Show the cash method + received/change/keypad affordances. */
  allowCash: boolean;
  /** Show the manual reference input for methods that require it. */
  allowReference: boolean;
  /** Show the optional tip input (added on top of the base). */
  allowTip: boolean;
  /** Expose the "credito" mode (installment-plan creation). */
  allowCredit: boolean;
  /** Expose Wompi methods + the Wompi sub-method fields. */
  allowWompi: boolean;
  /** Expose wallet methods + balance display. */
  allowWallet: boolean;
  /** Whether a selected customer is mandatory before submit. */
  requireCustomer: boolean;
  /** Allow the operator to override the amount to charge. */
  allowAmountOverride: boolean;
  /**
   * Show the on-screen numeric keypad for cash. Off in every context: a consumer
   * that offers it binds the store setting (`isOnscreenKeypadEnabled`).
   */
  showKeypad: boolean;
  /** Allow splitting the total across multiple payment methods (multi-tender). */
  allowMultiTender: boolean;
}

/**
 * NORMALIZED submit payload — a SUPERSET that covers every consumer. Not every
 * field is populated on every charge; the parent reads the ones its domain DTO
 * needs and ignores the rest.
 *
 * Translation cheat-sheet (Phase 4):
 *  - POS `PayOrderDto`      → { store_payment_method_id: storePaymentMethodId,
 *                              payment_type: methodType==='wompi'?'online':'direct',
 *                              amount_received: amountReceived, amount, installment_id: installmentId,
 *                              payment_reference: reference }
 *  - table `TablePaymentSubmit` → { store_payment_method_id, amount_received: amountReceived,
 *                              payment_reference: reference, tip_amount: tip }
 *  - membership `RenewMembershipDto` → { store_payment_method_id: storePaymentMethodId, amount }
 */
/**
 * Multi-tender leg: one payment method + amount within a split contado payment.
 * Mirrors the backend DTO `{ store_payment_method_id, amount, amount_received?,
 * payment_reference?, bank_account_id? }`. `method` is a UI-only label echo and
 * is NEVER sent to the backend.
 */
export interface PaymentLeg {
  /** Store payment method row id for this leg. */
  storePaymentMethodId: number;
  /** Canonical method type of this leg. */
  methodType: string;
  /** Amount charged on this leg. */
  amount: number;
  /** Cash tendered (cash legs only). */
  amountReceived?: number;
  /** Change owed back (cash legs only). */
  change?: number;
  /** Manual reference (card last-4, transfer ref, …). */
  reference?: string;
  /** Destination bank account id (`bank_accounts.id`) for transfer legs. */
  bankAccountId?: number;
  /** UI-only label echo. NEVER sent to the backend. */
  method?: { label?: string };
}

/** QUI-1519 — lo que alguien avisó que pagó: el cobro abre con esto ya puesto. */
export interface PresetPaymentLeg {
  storePaymentMethodId: number;
  amount: number;
  reference?: string | null;
  bankAccountId?: number | null;
}

export interface PaymentSubmit {
  /** Store payment method row id, or `null` when a manual method was chosen. */
  storePaymentMethodId: number | null;
  /** Canonical method type (or the manual method's `value`). */
  methodType: PaymentMethodType | string;
  /** Base amount to charge (`effectiveBase`: override ?? remaining ?? amount). */
  amount: number;
  /** Cash tendered (cash method only). */
  amountReceived?: number;
  /** Change owed back (cash method only). */
  change?: number;
  /** Manual reference (card last-4, transfer ref, …). */
  reference?: string;
  /**
   * QUI-728 — id de la cuenta bancaria de destino (`bank_accounts.id`) para el
   * pago por transferencia. Lo elige el cajero en el selector del collector; el
   * backend lo valida y lo persiste en `payments.bank_account_id`.
   */
  bankAccountId?: number;
  /** Optional tip on top of the base. */
  tip?: number;
  /**
   * T1 — modo de la propina. 'percentage' → `tipValue` es el % (0-100);
   * 'fixed' → `tipValue` es el monto libre (en ese caso coincide con
   * `tip`). Si el operador solo escribe el monto sin elegir modo, el
   * backend asume 'fixed' por default.
   */
  tipType?: 'percentage' | 'fixed';
  /**
   * T1 — valor CRUDO de la propina. Si `tipType='percentage'`, el %
   * aplicado (0-100). Si `tipType='fixed'`, el monto (coincide con
   * `tip`). `tip` siempre lleva el monto ya resuelto (regla del dueño: la
   * propina pactada no puede moverse si cambia el subtotal).
   */
  tipValue?: number;
  /**
   * true cuando la propina viaja tal cual la sugerida por la tienda: casilla
   * «Pago incluye propina» marcada y tipo/valor sin editar.
   */
  tipFromSuggested?: boolean;
  /**
   * QUI-1362 — el cajero quitó la propina que la cuenta ya traía (p. ej. de un
   * cobro anulado) sin poner otra. El consumidor lo traduce a `tip_amount: 0`.
   */
  removesPriorTip?: boolean;
  /**
   * T1 — id del mesero que recibe la propina. Opcional: el mostrador
   * sin meseros puede cobrar sin este dato. El backend lo persiste
   * en `orders.tip_waiter_id` con FK a `users(id) ON DELETE SET NULL`.
   */
  tipWaiterId?: number | null;
  /** contado | credito. */
  mode: PaymentMode;
  /** Id of the pre-existing installment being paid against (if any). */
  installmentId?: number;
  /** New installment-plan terms (credito mode only). */
  credit?: CreditTerms;
  /** Wompi sub-method + raw payload (wompi method only). */
  wompi?: WompiSlice;
  /** Resolved wallet id (parent fills this after `walletLookup`). */
  walletId?: number;
  /** Customer id when known. */
  customerId?: number | string | null;
  /** Free-form note (parent may set). */
  notes?: string;
  /** The full method object that was selected (echoed back for convenience). */
  method: PaymentMethod;
  /** Multi-tender legs (present only on split contado payments). */
  legs?: PaymentLeg[];
  /**
   * `pos-flat` abono: true when the contado payment is below the total.
   * `legs` then carries the legs that add up to `paidAmount`.
   */
  partial?: boolean;
  /** Amount collected now when `partial` (Σ legs). */
  paidAmount?: number;
  /**
   * QUI-1160: the sale has nothing to charge ($0). No payment method travels
   * and no payment row is created; `storePaymentMethodId` is `null`.
   */
  noCharge?: boolean;
}

/** Lightweight, catalog-free method option (AR/AP and other manual flows). */
export interface ManualPaymentMethod {
  value: string;
  label: string;
  icon?: string;
}

/**
 * QUI-728 — proyección mínima de una cuenta bancaria para el selector de
 * transferencia: `{ id, name, bank_name, account_number }`. Nunca debe exponer
 * `current_balance`, `opening_balance`, `chart_account_id` ni `column_mapping`
 * (el saldo bancario no es asunto de una pantalla cuyo único propósito es
 * elegir a qué cuenta pagar). Viene en el `custom_config.accounts` del método
 * `bank_transfer`.
 */
export interface BankAccountOption {
  id?: number | null;
  name?: string | null;
  bank_name?: string;
  /** `otro` si el banco se escribió a mano (QUI-1461). */
  bank_code?: string | null;
  account_number?: string;
  /** Llave Bre-B, aparte del número (QUI-1461). */
  bre_b_key?: string | null;
  /** `false`: la administra la organización; desde la tienda solo se usa. */
  can_edit?: boolean;
  /**
   * S3 key persistida de la imagen/logo de la cuenta (sin URL firmada).
   * La URL firmada de lectura la entrega el backend por separado.
   */
  image_s3_key?: string | null;
  /**
   * URL firmada (TTL corto) de la imagen de la cuenta, o null si no tiene
   * imagen. Nunca persiste en BD: la resuelve el backend a cada lectura.
   */
  image_url?: string | null;
}

/**
 * La misma cuenta, ya normalizada para el `<select>` del cajero.
 *
 * Existe por una razón concreta: una entrada migrada por
 * `20260829095000_bank_transfer_config_accounts` **no tiene**
 * `bank_accounts.id` — el legado guardaba los datos sueltos en el JSON, sin
 * fila en la tabla. Con el id como valor de la opción, esa cuenta se pintaba
 * `value="undefined"`, la selección se coaccionaba a `null` y la compuerta de
 * cobro no abría nunca: la tienda migrada no podía cobrar por transferencia.
 * `key` siempre existe; `id` es la FK real o `null`.
 */
export interface BankAccountSelectOption extends BankAccountOption {
  /** Identidad estable dentro del selector: `id:<n>` o `legacy:<índice>`. */
  key: string;
  /**
   * FK a `bank_accounts.id`, o `null` si la entrada es legado. Un `null` viaja
   * como `bank_account_id` ausente y el pago cae en la pantalla "Pagos sin
   * asignar" de E.2 para asignación manual — degradación deliberada.
   */
  id: number | null;
}

/**
 * Sane per-context defaults. A flag left `undefined` on the component resolves
 * to the value here for the active `context`.
 */
export const DEFAULT_CONFIG_BY_CONTEXT: Record<PaymentContext, PaymentCollectorConfig> = {
  generic: {
    allowCash: true,
    allowReference: true,
    allowTip: false,
    allowCredit: false,
    allowWompi: false,
    allowWallet: false,
    requireCustomer: false,
    allowAmountOverride: true,
    showKeypad: false,
    allowMultiTender: false,
  },
  pos: {
    allowCash: true,
    allowReference: true,
    // T1 — la propina del POS caja vive dentro del collector desde
    // este commit. La duplicación manual que tenía el step de cobro
    // se eliminó; ahora toda la UI de propina (toggle Monto/Porcentaje
    // + input mesero) la renderiza la tarjeta `pc-card` del collector
    // y la emite en el submit con `tip_type` / `tip_value` /
    // `tip_waiter_id`. El POS caja ya tenía backend listo.
    allowTip: true,
    allowCredit: true,
    allowWompi: true,
    allowWallet: true,
    requireCustomer: false,
    allowAmountOverride: false,
    showKeypad: false,
    allowMultiTender: false,
  },
  ecommerce: {
    allowCash: false,
    allowReference: true,
    allowTip: false,
    allowCredit: false,
    allowWompi: true,
    allowWallet: false,
    requireCustomer: true,
    allowAmountOverride: false,
    showKeypad: false,
    allowMultiTender: false,
  },
  membership: {
    allowCash: true,
    allowReference: true,
    allowTip: false,
    allowCredit: false,
    allowWompi: true,
    allowWallet: false,
    requireCustomer: false,
    allowAmountOverride: true,
    showKeypad: false,
    allowMultiTender: false,
  },
  table: {
    allowCash: true,
    allowReference: true,
    allowTip: true,
    allowCredit: false,
    // Table checkout settles directly via `payTableSession`
    // (POST /store/payments/pos): it cannot drive the async Wompi online flow
    // nor a wallet charge (no customer is wired into the mesa session). Exposing
    // them would let an operator pick a method that silently can't be processed.
    allowWompi: false,
    allowWallet: false,
    requireCustomer: false,
    allowAmountOverride: false,
    showKeypad: false,
    allowMultiTender: false,
  },
  order: {
    allowCash: true,
    allowReference: true,
    // T1 — la propina del flujo `order` (cobro desde el detalle de
    // orden) la renderiza la misma tarjeta del collector que usan
    // POS y mesa. Antes estaba apagada porque el endpoint
    // `flow/pay` no aceptaba los metadatos; ahora el backend ya
    // los acepta y el DTO del submit los emite.
    allowTip: true,
    allowCredit: false,
    // Order settlement goes through `flow/pay` | `flow/credit-payment`, which
    // accept a direct/reference PayOrderDto only — there is no order-flow
    // endpoint that processes an async Wompi charge or a wallet debit. Keep them
    // off so the operator is never offered a method the flow can't complete.
    allowWompi: false,
    allowWallet: false,
    requireCustomer: false,
    allowAmountOverride: false,
    showKeypad: false,
    allowMultiTender: false,
  },
  ar: {
    allowCash: true,
    allowReference: true,
    allowTip: false,
    allowCredit: false,
    allowWompi: false,
    allowWallet: false,
    requireCustomer: false,
    allowAmountOverride: true,
    showKeypad: false,
    allowMultiTender: false,
  },
  ap: {
    allowCash: true,
    allowReference: true,
    allowTip: false,
    allowCredit: false,
    allowWompi: false,
    allowWallet: false,
    requireCustomer: false,
    allowAmountOverride: true,
    showKeypad: false,
    allowMultiTender: false,
  },
};
