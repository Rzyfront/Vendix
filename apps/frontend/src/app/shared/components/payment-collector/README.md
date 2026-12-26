# Payment Collector (`app-payment-collector`)

Reusable, capability-driven charge widget (Vendix Phase 3). It renders a payment
method grid plus every detail a method needs (cash + keypad, reference, tip,
wallet balance, Wompi sub-methods, credit installment plan) and emits ONE
normalized `PaymentSubmit`. The parent translates that superset into its domain
DTO (POS, table, membership, AR/AP, …).

- **Headless**: `app-payment-collector` carries no modal chrome.
- **Wrapper**: `app-payment-modal` = `app-modal` + collector body + footer submit.
- **Zoneless + signals**: every concern is an independent signal; Wompi and
  credit slices are delegated to child components via `model()` two-way bindings.
- **No charging backend**: wallet balance and Wompi processing are the parent's
  job (`walletLookup` output, `wompi` slice). The only network the widget does on
  its own is the read-only method catalog (`autoLoad`) and the PSE bank list.

## Usage

### Headless

```html
<app-payment-collector
  [amount]="order.total"
  [context]="'pos'"
  [customer]="customer"
  (submit)="onPay($event)"
  (walletLookup)="loadWallet($event.id)"
  (requestCustomer)="openCustomerPicker()"
/>
```

Drive submit from the parent using the exposed `canSubmit()` and
`triggerSubmit()` (see wrapper for the footer pattern).

### Modal wrapper

```html
<app-payment-modal
  [(open)]="payOpen"
  [amount]="order.total"
  [context]="'order'"
  [isProcessing]="processing()"
  [walletInfo]="wallet()"
  (submit)="onPay($event)"
/>
```

## Layouts and charging rules

`layout`: `flat` (default, POS) · `stepped` · `columns` (what `app-payment-modal`
and the order modal use): total and methods on the left, the detail of the chosen
method or the split on the right; one column on phones. `columns` projects
`[paymentHeader]` (left) and `[paymentNotice]` (right).

- `autoSelectMethod`: opens with a method chosen (`preferredMethod` if available,
  else cash, else the first direct one), so charging takes one tap.
- Cash arrives filled with the total; there are no quick-amount buttons. Bind
  `[showKeypad]` to the store's «Teclado táctil» with `isOnscreenKeypadEnabled`
  (`core/utils/onscreen-keypad.util.ts`); it is off in every context default.
- «Otro monto» (tip) always opens in money, showing what the current tip is worth
  without changing it; it reopens in % only if the person typed a percentage.
- `paymentResetKey`: change it on every opening to start from scratch.
- The reference is never required; it travels only when typed.
- A method with bank accounts always arrives with the first one chosen.
- Split: a leg the person did not edit absorbs any change of another leg, the
  tip, the coupon or the total (`rebalanceLegs`); edited legs are respected.
- Cents the currency does not show are absorbed on submit (`chargedLegs`): the
  legs always add up to the exact total.
- Two `triggerSubmit()` within 700 ms emit once.

## Configuration (capability flags)

Each flag is an independent `input<boolean>` that, when left unset, falls back to
the `context` default (`DEFAULT_CONFIG_BY_CONTEXT`).

`allowCash` · `allowReference` · `allowTip` · `allowCredit` · `allowWompi` ·
`allowWallet` · `requireCustomer` · `allowAmountOverride` · `showKeypad`

Contexts: `generic` · `pos` · `ecommerce` · `membership` · `table` · `order` ·
`ar` · `ap`.

## Data inputs

`amount` (required) · `remainingBalance` · `paymentMethods` · `autoLoad` ·
`isProcessing` · `installments` · `preSelectedInstallment` · `customer` ·
`manualMethods` · `context` · `currencyDecimals` · `walletInfo`.

## Outputs

`submit(PaymentSubmit)` · `closed` · `methodSelected(PaymentMethod)` ·
`requestCustomer` · `walletLookup({id})`.

## `PaymentSubmit`

Superset DTO. Not every field is set on every charge — the parent reads what its
domain needs:

```ts
interface PaymentSubmit {
  storePaymentMethodId: number | null;   // null for manual methods
  methodType: PaymentMethodType | string;
  amount: number;                        // effectiveBase (override ?? remaining ?? amount)
  amountReceived?: number; change?: number;
  reference?: string; tip?: number;
  mode: 'contado' | 'credito'; installmentId?: number;
  credit?: CreditTerms;                  // credito mode
  wompi?: { subMethod; payload };        // wompi method
  walletId?: number;                     // parent fills after walletLookup
  customerId?: number | string | null;
  notes?: string;
  method: PaymentMethod;
}
```

### Phase-4 DTO mapping

| Consumer | Domain DTO |
| --- | --- |
| POS | `PayOrderDto { store_payment_method_id, payment_type, amount_received?, amount?, installment_id?, payment_reference? }` |
| Table | `TablePaymentSubmit { store_payment_method_id, amount_received?, payment_reference?, tip_amount? }` |
| Membership | `RenewMembershipDto { store_payment_method_id, amount? }` |

## Files

- `payment-collector.model.ts` — `PaymentCollectorConfig`, `PaymentSubmit`, `PaymentContext`, defaults.
- `payment-collector.component.*` — headless collector.
- `payment-modal.component.ts` — modal wrapper.
- `payment-wompi-fields.component.*` — Wompi sub-method slice (`model()`).
- `payment-credit-fields.component.*` — credit installment slice (`model()`).

## Related skills

`vendix-payment-processors` · `vendix-zoneless-signals` · `vendix-frontend-modal`
· `vendix-currency-formatting` · `vendix-angular-forms` · `vendix-frontend-icons`.

## Tip policy (`tipPolicy`)

`tipPolicy = input<TipPolicy | null>(null)` (`core/utils/tip-policy.util.ts`).
`null` keeps the classic behavior (context `allowTip` decides). With a policy,
tips are on only if `allowTip` (ceiling) is true, the mode is `contado` and the
policy is active (`manualEnabled` and/or `suggested`).

- `suggested`: renders the «Pago incluye propina» checkbox (unchecked by
  default) with «Propina sugerida (10 %): $X». Checking it applies the suggested
  type/value; with `manualEnabled` the amount stays editable in the manual card.
  `PaymentSubmit.tipFromSuggested` is `true` when it travels unedited.
- `manualEnabled` without `suggested`: the classic manual tip card.
- The tip block lives in the header of the Método sub-step (stepped) / before the
  methods block (flat), so the total is split across methods WITH the tip.
  In `columns` it is one row of choices («Sin propina», the suggestion, «Otro»).
- `variant="pos-flat"` (POS): no «Propina» button in the header; the tip is one
  compact chip (`[data-testid="pos-tip-chip"]`, 40-60 px): «Incluir propina»
  checkbox with the suggested % and amount, «Otro monto» / «Agregar propina»
  opening the amount editor inline (closed by «Listo» / Enter) and «Quitar
  propina» (`clearTip`). Other variants keep the card described above.
- `PaymentSubmit.tip` is the resolved amount; `tipValue` is the raw value (the %
  when `tipType='percentage'`).
