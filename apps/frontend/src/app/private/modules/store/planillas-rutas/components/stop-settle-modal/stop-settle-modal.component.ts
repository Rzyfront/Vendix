import { Component, OnInit, computed, effect, input, output, signal, untracked } from "@angular/core";
import { FormsModule } from '@angular/forms';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  PartialDeliveryEditorComponent,
  PartialDeliveryValue,
} from '../partial-delivery-editor/partial-delivery-editor.component';
import {
  DispatchRouteStop,
  DispatchRouteStopResult,
  SettleStopDto,
} from '../../interfaces/planilla.interface';
import { CARD_TERMINAL_DUE_LABEL, cardTerminalDue } from '../../utils/card-terminal-due.util';

/**
 * Settle modal. Asks only for what is really owed (`pending_amount`), once.
 *
 *   - Paid stop (prepaid / pending 0): no amount input; shows the remisión value
 *     with a «Pagada» badge; "Entregada" sends collected 0.
 *   - Datáfono pending: not paid, but nothing is collected on the route either;
 *     shows «Por cobrar con datáfono» with the missing amount.
 *   - COD / free credit: collected + withholding must EQUAL the pending amount
 *     (prefilled with it).
 *   - Installments credit: any collection from 0 up to the pending amount; the
 *     rest stays in accounts receivable.
 *   - `rejected`: no collection.
 * - `partial` (Entrega parcial): the shared partial-delivery editor lists the
 *   note items; the amount owed is the one chosen there (whole order or only
 *   what was delivered) and is collected like a delivery.
 * Withholding capture only for withholding agents. The payload never carries
 * `anticipo_amount` or `credit_amount`.
 */
@Component({
  selector: 'app-stop-settle-modal',
  standalone: true,
  imports: [
    FormsModule,
    CurrencyPipe,
    ModalComponent,
    InputComponent,
    SelectorComponent,
    IconComponent,
    PartialDeliveryEditorComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      title="Liquidar Parada"
      size="md"
      (cancel)="close.emit()"
    >
      <div class="space-y-4">
        <!-- Cliente + remisión -->
        <div class="flex items-start gap-3">
          <span
            class="flex h-10 w-10 items-center justify-center rounded-[0.625rem] flex-shrink-0"
            style="color: var(--vx-primary-text, var(--color-primary)); background: rgba(var(--color-primary-rgb, 126, 215, 165), 0.1); border: 1px solid rgba(var(--color-primary-rgb, 126, 215, 165), 0.18);"
          >
            <app-icon name="user" [size]="20"></app-icon>
          </span>
          <div class="min-w-0 flex-1">
            <p class="text-sm font-bold text-text-primary truncate">
              {{ customerName() }}
            </p>
            <div class="mt-1 flex flex-wrap items-center gap-2">
              <span
                class="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-[11px] text-text-secondary"
              >
                <app-icon name="file-text" [size]="12"></app-icon>
                {{ dispatchNumber() }}
              </span>
              <span class="text-[11px] text-text-secondary">
                Parada #{{ stop().stop_sequence }}
              </span>
            </div>
          </div>
        </div>

        <!-- Valor de la remisión / monto a recaudar -->
        <div class="rounded-xl border border-border bg-surface p-3">
          @if (alreadyPaid()) {
            <div class="flex items-center justify-between gap-2">
              <div>
                <span
                  class="mb-0.5 block text-[11px] font-bold uppercase tracking-wide text-text-secondary"
                >
                  Valor de la remisión
                </span>
                <span class="font-mono text-xl font-bold text-text-primary">
                  {{ grandTotal() | currency }}
                </span>
              </div>
              @if (cardDue() > 0) {
                <span
                  class="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900"
                >
                  <app-icon name="credit-card" [size]="12"></app-icon>
                  {{ cardDueLabel }}
                </span>
              } @else {
                <span
                  class="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800"
                >
                  <app-icon name="check" [size]="12"></app-icon>
                  Pagada
                </span>
              }
            </div>
            @if (cardDue() > 0) {
              <p class="mt-2 text-xs text-amber-900">
                Esta orden no está pagada: cobra
                <strong>{{ cardDue() | currency }}</strong> con datáfono. El cobro
                se registra con «Registrar pago» en la orden, no en la ruta.
              </p>
            } @else {
              <p class="mt-2 text-xs text-text-secondary">
                Esta orden ya está pagada: no hay nada que recaudar. Solo confirma
                la entrega.
              </p>
            }
          } @else {
            <span
              class="mb-0.5 block text-[11px] font-bold uppercase tracking-wide text-text-secondary"
            >
              A recaudar
            </span>
            <span class="font-mono text-xl font-bold text-text-primary">
              {{ owed() | currency }}
            </span>
            @if (!isPartial() && pending() < grandTotalNum()) {
              <p class="mt-1 text-xs text-text-secondary">
                Valor de la remisión {{ grandTotal() | currency }}; ya se abonó
                {{ grandTotalNum() - pending() | currency }}.
              </p>
            }
          }
        </div>

        @if (isWithholdingAgent() && !isPaid()) {
          <div
            class="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
          >
            <strong>Cliente agente retenedor.</strong> El cliente paga el
            <em>neto</em> y entrega un certificado de retención (retefuente /
            reteiva / reteica). Registra el desglose: el recaudo se ajusta
            solo para que <strong>recaudo + retención = a recaudar</strong>.
          </div>
        }

        <app-selector
          label="Resultado"
          [options]="resultOptions"
          [(ngModel)]="result"
        ></app-selector>

        @if (isPartial()) {
          <app-partial-delivery-editor
            [items]="noteItems()"
            [pendingAmount]="pending()"
            [isPrepaid]="alreadyPaid()"
            [cardDue]="cardDue()"
            [isCredit]="isCredit()"
            (valueChange)="partialValue.set($event)"
          ></app-partial-delivery-editor>
        }

        @if (collects() && !isPaid()) {
          <div class="grid grid-cols-2 gap-2">
            <app-selector
              label="Método"
              [class.col-span-2]="isMixed()"
              [options]="paymentMethodOptions"
              [(ngModel)]="paymentMethod"
            ></app-selector>
            @if (!isMixed()) {
              <app-input
                label="Recaudado"
                [currency]="true"
                [(ngModel)]="collectedAmount"
              ></app-input>
            }
          </div>
          @if (isMixed()) {
            <div class="grid grid-cols-1 gap-2 sm:grid-cols-3" data-testid="mixed-payment">
              <app-input
                label="Efectivo"
                [currency]="true"
                [(ngModel)]="mixedCash"
              ></app-input>
              <app-input
                label="Transferencia"
                [currency]="true"
                [(ngModel)]="mixedTransfer"
              ></app-input>
              <app-input
                label="Tarjeta"
                [currency]="true"
                [(ngModel)]="mixedCard"
              ></app-input>
            </div>
          }

          @if (isWithholdingAgent()) {
            <div class="rounded-md border border-border bg-surface p-2 space-y-2">
              <p class="text-xs font-medium text-text-secondary">
                Desglose de retención (se descuenta de lo que cobras):
              </p>
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <app-input
                  label="Retefuente"
                  [currency]="true"
                  [(ngModel)]="retefuente"
                ></app-input>
                <app-input
                  label="Reteiva"
                  [currency]="true"
                  [(ngModel)]="reteiva"
                ></app-input>
                <app-input
                  label="Reteica"
                  [currency]="true"
                  [(ngModel)]="reteica"
                ></app-input>
              </div>
              <div class="flex justify-between text-xs text-text-secondary">
                <span>Retención total</span>
                <strong class="text-text-primary">{{
                  withholdingTotal() | currency
                }}</strong>
              </div>
            </div>
          }

          @if (isInstallments()) {
            @if (overCollected()) {
              <div
                class="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
              >
                El recaudo ({{ collectedTotal() | currency }}) no puede superar
                lo que se debe ({{ owed() | currency }}).
              </div>
            } @else if (balanceLeft() > 0) {
              <div
                class="rounded-md border border-border bg-surface px-3 py-2 text-xs text-text-secondary"
              >
                Saldo quedará en cartera:
                <strong class="text-text-primary">{{
                  balanceLeft() | currency
                }}</strong>
              </div>
            }
          } @else if (!coversTotal()) {
            <div
              class="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
            >
              @if (isWithholdingAgent()) {
                Recaudo ({{ collectedTotal() | currency }}) + retención ({{
                  withholdingTotal() | currency
                }}) debe ser igual a lo que se debe ({{ owed() | currency }}).
              } @else {
                El monto recaudado ({{ collectedTotal() | currency }}) debe ser
                igual a lo que se debe ({{ owed() | currency }}). Cobra ese
                monto o registra la parada como <strong>rechazada</strong>.
              }
            </div>
          }
        }

        @if (isRejected()) {
          <div
            class="rounded-md border border-border bg-surface px-3 py-2 text-xs text-text-secondary"
          >
            La parada se marcará como <strong>rechazada</strong>. No se
            registrará recaudo.
          </div>
          <app-input
            label="Motivo (opcional)"
            [(ngModel)]="rejectReason"
          ></app-input>
        }
      </div>

      <div slot="footer" class="flex gap-2">
        <button
          type="button"
          (click)="close.emit()"
          class="flex-1 rounded-md border border-border bg-surface px-4 py-2 text-sm"
        >
          Cancelar
        </button>
        <button
          type="button"
          (click)="submit()"
          [disabled]="inFlight() || busy() || !canConfirm()"
          class="flex-1 rounded-md bg-primary-600 text-white px-4 py-2 text-sm font-medium disabled:opacity-50"
        >
          {{ inFlight() || busy() ? 'Guardando...' : 'Confirmar' }}
        </button>
      </div>
    </app-modal>
  `,
})
export class StopSettleModalComponent implements OnInit {
  readonly stop = input.required<DispatchRouteStop>();
  readonly grandTotal = input.required<number>();
  /**
   * True when the stop's dispatch note was already paid before dispatch.
   * The backend forces collected_amount=0 and payment_method='prepaid' in
   * that case; the modal surfaces a banner and hides the collected/method
   * fields so the operator does not enter a value that will be discarded.
   */
  readonly isPrepaid = input<boolean>(false);

  /**
   * Live amount still owed (backend `pending_amount`). When absent the modal
   * falls back to the remisión total (or 0 when prepaid).
   */
  readonly pendingAmount = input<number | null | undefined>(null);

  /** Parent request in flight: locks the confirm button (no double submit). */
  readonly busy = input<boolean>(false);

  readonly cardDueLabel = CARD_TERMINAL_DUE_LABEL;

  /** Datáfono payment still pending on the order (0 when it does not apply). */
  readonly cardDue = computed(() => cardTerminalDue(this.stop()));

  /** Nothing is collected on the route: paid before, or charged by datáfono. */
  private readonly noRouteCollection = computed(
    () => this.isPrepaid() || this.cardDue() > 0,
  );

  readonly grandTotalNum = computed(() => Number(this.grandTotal()) || 0);

  /** What is still owed, in currency units, rounded to cents. */
  readonly pending = computed(() => {
    const p = this.pendingAmount();
    const base = p == null ? (this.noRouteCollection() ? 0 : this.grandTotalNum()) : Number(p) || 0;
    return Math.max(Math.round(base * 100) / 100, 0);
  });

  /** Nothing pending for the route (prepaid, datáfono or zero pending). */
  readonly alreadyPaid = computed(() => this.noRouteCollection() || this.pending() <= 0);

  /** Nothing left to collect now: paid, or a partial delivery that owes 0. */
  readonly isPaid = computed(() => this.noRouteCollection() || this.owed() <= 0);

  /** Dispatch-note lines handed to the partial-delivery editor. */
  readonly noteItems = computed(() => this.stop()?.dispatch_note?.dispatch_note_items ?? []);

  /** Latest value emitted by the partial-delivery editor. */
  readonly partialValue = signal<PartialDeliveryValue | null>(null);

  /**
   * What must be collected now: the live pending amount, or, for a partial
   * delivery, the amount of the collection mode chosen in the editor.
   */
  readonly owed = computed(() => {
    const v = this.partialValue();
    if (this.isPartial() && v) {
      return Math.max(Math.round(v.expected_amount * 100) / 100, 0);
    }
    return this.pending();
  });

  /**
   * Installments credit may be delivered with a partial (even 0) collection;
   * the balance stays in accounts receivable. Needs `order.payment_form` and
   * `order.credit_type` on the stop's dispatch note.
   */
  /** Credit sale (payment_form '2'): a partial delivery collects the whole order. */
  readonly isCredit = computed(
    () => this.stop()?.dispatch_note?.order?.payment_form === '2',
  );

  readonly isInstallments = computed(() => {
    const order = this.stop()?.dispatch_note?.order;
    return order?.payment_form === '2' && order?.credit_type === 'installments';
  });

  /**
   * True when the dispatch note's customer is a withholding agent. Sourced
   * from `dispatch_note.customer_is_withholding_agent` (top-level alias) with a
   * fallback to the nested `customer.is_withholding_agent`. Only then does the
   * modal expose the retefuente/reteiva/reteica capture; the backend
   * re-validates the rule on settle (requires a breakdown with sum > 0 for a
   * `delivered` withholding-agent stop).
   */
  readonly isWithholdingAgent = computed(() => {
    const note = this.stop()?.dispatch_note;
    return !!(
      note?.customer_is_withholding_agent ?? note?.customer?.is_withholding_agent
    );
  });

  /** Customer name for the summary header (falls back to a placeholder). */
  readonly customerName = computed<string>(
    () => this.stop()?.dispatch_note?.customer_name || '(Cliente)',
  );

  /** Dispatch-note number shown as a chip in the summary header. */
  readonly dispatchNumber = computed<string>(
    () => this.stop()?.dispatch_note?.dispatch_number || '—',
  );

  readonly close = output<void>();
  readonly submitted = output<SettleStopDto>();

  constructor() {
    // Unlock the confirm button once the parent request finishes (error path).
    effect(() => {
      if (!this.busy()) this.inFlight.set(false);
    });
    // Partial delivery: when the amount owed changes (units / collection mode),
    // the collection is prefilled with it again.
    effect(() => {
      const owed = this.owed();
      if (!this.isPartial()) return;
      untracked(() => {
        this.collectedTouched = false;
        this.applyCollected(owed - (this.isWithholdingAgent() ? this.withholdingTotal() : 0));
      });
    });
  }

  ngOnInit(): void {
    // Prefill the collection with what is really owed (not the remisión total).
    if (!this.isPaid()) this.applyCollected(this.pending());
  }

  private collectedTouched = false;

  private applyCollected(value: number): void {
    const v = Math.max(Math.round(value * 100) / 100, 0);
    this._collectedAmount = v;
    this.collectedSig.set(v);
    if (this.isMixed()) this.fillMixedCash();
  }

  /** What the payment methods must add up to. */
  private toCollect(): number {
    return Math.max(
      this.owed() - (this.isWithholdingAgent() ? this.withholdingTotal() : 0),
      0,
    );
  }

  /** Cash takes what the other methods do not cover, until edited by hand. */
  private fillMixedCash(): void {
    if (this.mixedCashTouched) return;
    const rest =
      this.toCents(this.toCollect()) -
      this.toCents(this.mixedTransferSig()) -
      this.toCents(this.mixedCardSig());
    this.mixedCashSig.set(Math.max(rest, 0) / 100);
  }

  /** Keep cash = pending - withholding until the operator edits cash by hand. */
  private syncAutoCollected(): void {
    if (!this.isWithholdingAgent()) return;
    if (this.isMixed()) this.fillMixedCash();
    if (this.collectedTouched) return;
    this.applyCollected(this.owed() - this.withholdingTotal());
  }

  /**
   * Outcomes: full delivery (cobro total), partial delivery (items not
   * delivered, collection chosen in the editor) or rejection. Half/credit/
   * advance payments are not a supported flow on a dispatch route. A
   * withholding agent still settles 100% of what is owed: cash + withholding
   * certificate together cover it.
   */
  readonly resultOptions: SelectorOption[] = [
    { value: 'delivered', label: 'Entregada y cobrada (total)' },
    { value: 'partial', label: 'Entrega parcial' },
    { value: 'rejected', label: 'Rechazada' },
  ];

  readonly paymentMethodOptions: SelectorOption[] = [
    { value: 'cash', label: 'Efectivo' },
    { value: 'transfer', label: 'Transferencia' },
    { value: 'card', label: 'Tarjeta' },
    { value: 'mixed', label: 'Combinado' },
  ];

  /** Selected outcome — bound to the selector via ngModel. Mirrored to a signal. */
  private _result: DispatchRouteStopResult = 'delivered';
  get result(): DispatchRouteStopResult {
    return this._result;
  }
  set result(value: DispatchRouteStopResult) {
    this._result = value;
    this.resultSig.set(value);
  }

  /** Collected amount (raw numeric from the currency CVA). Mirrored to a signal. */
  private _collectedAmount = 0;
  get collectedAmount(): number {
    return this._collectedAmount;
  }
  set collectedAmount(value: number) {
    this.collectedTouched = true;
    this._collectedAmount = value;
    this.collectedSig.set(Number(value) || 0);
  }

  /** Withholding breakdown fields (only used for withholding agents). */
  private _retefuente = 0;
  get retefuente(): number {
    return this._retefuente;
  }
  set retefuente(value: number) {
    this._retefuente = value;
    this.retefuenteSig.set(Number(value) || 0);
    this.syncAutoCollected();
  }

  private _reteiva = 0;
  get reteiva(): number {
    return this._reteiva;
  }
  set reteiva(value: number) {
    this._reteiva = value;
    this.reteivaSig.set(Number(value) || 0);
    this.syncAutoCollected();
  }

  private _reteica = 0;
  get reteica(): number {
    return this._reteica;
  }
  set reteica(value: number) {
    this._reteica = value;
    this.reteicaSig.set(Number(value) || 0);
    this.syncAutoCollected();
  }

  get paymentMethod(): string {
    return this.paymentMethodSig();
  }
  set paymentMethod(value: string) {
    this.paymentMethodSig.set(value);
    if (this.isMixed()) {
      this.mixedCashTouched = false;
      this.fillMixedCash();
    }
  }

  get mixedCash(): number {
    return this.mixedCashSig();
  }
  set mixedCash(value: number) {
    this.mixedCashTouched = true;
    this.mixedCashSig.set(Number(value) || 0);
  }

  get mixedTransfer(): number {
    return this.mixedTransferSig();
  }
  set mixedTransfer(value: number) {
    this.mixedTransferSig.set(Number(value) || 0);
    this.fillMixedCash();
  }

  get mixedCard(): number {
    return this.mixedCardSig();
  }
  set mixedCard(value: number) {
    this.mixedCardSig.set(Number(value) || 0);
    this.fillMixedCash();
  }

  rejectReason = '';
  readonly inFlight = signal(false);

  private mixedCashTouched = false;
  private readonly paymentMethodSig = signal('cash');
  private readonly mixedCashSig = signal(0);
  private readonly mixedTransferSig = signal(0);
  private readonly mixedCardSig = signal(0);
  /** The customer pays with more than one method. */
  readonly isMixed = computed(() => this.paymentMethodSig() === 'mixed');

  // Signal mirrors so templates/computed react in the zoneless runtime.
  private readonly resultSig = signal<DispatchRouteStopResult>('delivered');
  private readonly collectedSig = signal(0);
  private readonly retefuenteSig = signal(0);
  private readonly reteivaSig = signal(0);
  private readonly reteicaSig = signal(0);

  readonly isDelivered = computed(() => this.resultSig() === 'delivered');
  readonly isPartial = computed(() => this.resultSig() === 'partial');
  readonly isRejected = computed(() => this.resultSig() === 'rejected');
  /** Delivered or partial: both collect what is owed. */
  readonly collects = computed(() => this.isDelivered() || this.isPartial());

  /** Sum of the withholding breakdown = `withholding_amount` sent to the backend. */
  readonly withholdingTotal = computed(
    () => this.retefuenteSig() + this.reteivaSig() + this.reteicaSig(),
  );

  private readonly toCents = (v: number) => Math.round((Number(v) || 0) * 100);

  /** Money received now, whatever the method. */
  readonly collectedTotal = computed(() =>
    this.isMixed()
      ? (this.toCents(this.mixedCashSig()) +
          this.toCents(this.mixedTransferSig()) +
          this.toCents(this.mixedCardSig())) /
        100
      : this.collectedSig() || 0,
  );

  private readonly paidSoFar = computed(
    () =>
      this.collectedTotal() +
      (this.isWithholdingAgent() ? this.withholdingTotal() : 0),
  );

  /**
   * COD / free credit: cash + withholding must EQUAL what is owed (compared in
   * integer cents, like the backend). Paid stops need nothing.
   */
  readonly coversTotal = computed(() => {
    if (this.isPaid()) return true;
    return this.toCents(this.paidSoFar()) === this.toCents(this.owed());
  });

  /** Installments credit: collected + withholding above the debt. */
  readonly overCollected = computed(
    () => this.toCents(this.paidSoFar()) > this.toCents(this.owed()),
  );

  /** Installments credit: balance that stays in accounts receivable. */
  readonly balanceLeft = computed(() =>
    Math.max(this.owed() - this.paidSoFar(), 0),
  );

  /**
   * Confirm is allowed when the stop is rejected; when it is paid (collected
   * 0); for installments credit with 0 <= paid <= pending; otherwise only when
   * cash + withholding equals what is owed. A withholding agent additionally
   * needs a breakdown sum > 0 (backend requirement).
   */
  readonly canConfirm = computed(() => {
    if (this.isRejected()) return true;
    if (!this.collects()) return false;
    if (this.isPartial() && !this.partialValue()?.valid) return false;
    if (this.isPaid()) return true;
    if (this.isWithholdingAgent() && this.withholdingTotal() <= 0) return false;
    if (this.isInstallments()) return !this.overCollected();
    return this.coversTotal();
  });

  submit() {
    if (!this.canConfirm() || this.inFlight() || this.busy()) return;
    this.inFlight.set(true);

    if (this.isRejected()) {
      this.submitted.emit({
        result: 'rejected',
        collected_amount: 0,
        change_amount: 0,
        ...(this.rejectReason.trim()
          ? { reason: this.rejectReason.trim().slice(0, 500) }
          : {}),
      });
      return;
    }

    // Delivered: full payment only. Prepaid stops collect 0; everyone else
    // must cover the full total (guarded by canConfirm). Withholding agents
    // settle the order 100% via cash + withholding certificate (no AR).
    const dto: SettleStopDto = {
      result: this.isPartial() ? 'partial' : 'delivered',
      collected_amount: this.isPaid() ? 0 : this.collectedTotal(),
      change_amount: 0,
      payment_method: this.alreadyPaid() ? 'prepaid' : this.paymentMethod,
    };

    if (this.isMixed() && !this.alreadyPaid()) {
      dto.payment_method = 'cash';
      if (!this.isPaid()) {
        dto.payment_breakdown = {
          cash: this.mixedCashSig(),
          transfer: this.mixedTransferSig(),
          card: this.mixedCardSig(),
        };
      }
    }

    const partial = this.partialValue();
    if (this.isPartial() && partial) {
      dto.partial_items = partial.partial_items;
      dto.partial_collection_mode = partial.partial_collection_mode;
    }

    if (this.isWithholdingAgent() && !this.isPaid()) {
      const breakdown: { retefuente?: number; reteiva?: number; reteica?: number } = {};
      if (this.retefuenteSig() > 0) breakdown.retefuente = this.retefuenteSig();
      if (this.reteivaSig() > 0) breakdown.reteiva = this.reteivaSig();
      if (this.reteicaSig() > 0) breakdown.reteica = this.reteicaSig();
      dto.withholding_breakdown = breakdown;
      dto.withholding_amount = this.withholdingTotal();
    }

    this.submitted.emit(dto);
  }
}
