import {
  Component,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  DispatchNoteItemSummary,
  PartialCollectionMode,
  PartialItemDisposition,
  PartialItemReason,
  PartialStopItemDto,
} from '../../interfaces/planilla.interface';

/** What the editor emits to its parent (settle modal / scanner row). */
export interface PartialDeliveryValue {
  partial_items: PartialStopItemDto[];
  /** Always 'full' for a prepaid stop (nothing to collect). */
  partial_collection_mode: PartialCollectionMode;
  /** Value of the undelivered items, rounded to cents. */
  undelivered_amount: number;
  /** What must be collected with the chosen mode (0 when prepaid). */
  expected_amount: number;
  /** All the partial-delivery rules hold (mirrors the backend). */
  valid: boolean;
}

interface LineState {
  qty: number;
  reason: PartialItemReason;
  note: string;
  disposition: PartialItemDisposition;
  dispositionReason: string;
  /** Serials marked as not delivered. */
  serials: number[];
}

let editorSeq = 0;
const toCents = (v: number): number => Math.round((Number(v) || 0) * 100);
const fromCents = (c: number): number => c / 100;

/**
 * Shared editor of a partial delivery: per item, how many units were NOT
 * delivered, why, and what happens to them (restock / discard with reason),
 * plus the collection choice (whole order vs only what was delivered).
 * Used by the manual settle modal and by every row of the AI scanner modal.
 */
@Component({
  selector: 'app-partial-delivery-editor',
  standalone: true,
  imports: [CurrencyPipe, IconComponent],
  template: `
    <div class="space-y-3" data-testid="partial-editor">
      <p class="text-xs text-text-secondary">
        Indica cuántas unidades <strong>no se entregaron</strong> en cada ítem.
        Lo no entregado genera una devolución.
      </p>

      @for (line of items(); track line.id) {
        <div class="rounded-lg border border-border bg-surface p-3 space-y-2">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <p class="text-sm font-semibold text-text-primary break-words">
                {{ itemName(line) }}
              </p>
              <p class="text-[11px] text-text-secondary">
                Despachado: {{ line.dispatched_quantity }} ·
                {{ unitValue(line) | currency }} c/u
              </p>
            </div>
          </div>

          <div>
            <label class="block text-xs font-medium text-text-secondary mb-1">
              No entregado (0 a {{ line.dispatched_quantity }})
            </label>
            <input
              type="number"
              inputmode="numeric"
              min="0"
              step="1"
              [max]="line.dispatched_quantity"
              [value]="state(line.id).qty"
              (input)="setQty(line, $event)"
              [attr.data-testid]="'qty_' + line.id"
              class="w-full px-2 py-2 text-sm border border-border rounded-md bg-surface text-text-primary focus:ring-1 focus:ring-primary-600 focus:border-primary-600"
            />
          </div>

          @if (asksSerials(line)) {
            <fieldset [attr.data-testid]="'serials_' + line.id">
              <legend class="block text-xs font-medium text-text-secondary mb-1">
                Seriales no entregados ({{ state(line.id).serials.length }} de
                {{ state(line.id).qty }})
              </legend>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-3">
                @for (serial of line.serials; track serial.id) {
                  <label class="flex min-h-11 items-center gap-2 text-sm text-text-primary cursor-pointer">
                    <input
                      type="checkbox"
                      class="h-4 w-4 flex-shrink-0"
                      [checked]="state(line.id).serials.includes(serial.id)"
                      (change)="toggleSerial(line.id, serial.id)"
                    />
                    <span class="min-w-0 break-all">{{ serial.serial_number }}</span>
                  </label>
                }
              </div>
            </fieldset>
          }

          @if (state(line.id).qty > 0) {
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label class="block text-xs font-medium text-text-secondary mb-1">
                  Motivo
                </label>
                <select
                  class="w-full px-2 py-2 text-sm border border-border rounded-md bg-surface text-text-primary"
                  [value]="state(line.id).reason"
                  (change)="setReason(line.id, $event)"
                  [attr.data-testid]="'reason_' + line.id"
                >
                  @for (o of reasonOptions; track o.value) {
                    <option [value]="o.value" [selected]="o.value === state(line.id).reason">
                      {{ o.label }}
                    </option>
                  }
                </select>
              </div>
              <div>
                <label class="block text-xs font-medium text-text-secondary mb-1">
                  Nota del motivo (opcional)
                </label>
                <input
                  type="text"
                  maxlength="255"
                  [value]="state(line.id).note"
                  (input)="setNote(line.id, $event)"
                  class="w-full px-2 py-2 text-sm border border-border rounded-md bg-surface text-text-primary"
                />
              </div>
              <div>
                <label class="block text-xs font-medium text-text-secondary mb-1">
                  Destino de lo devuelto
                </label>
                <select
                  class="w-full px-2 py-2 text-sm border border-border rounded-md bg-surface text-text-primary"
                  [value]="state(line.id).disposition"
                  (change)="setDisposition(line.id, $event)"
                  [attr.data-testid]="'disposition_' + line.id"
                >
                  @for (o of dispositionOptions; track o.value) {
                    <option [value]="o.value" [selected]="o.value === state(line.id).disposition">
                      {{ o.label }}
                    </option>
                  }
                </select>
              </div>
              @if (state(line.id).disposition === 'discard') {
                <div>
                  <label class="block text-xs font-medium text-text-secondary mb-1">
                    Motivo para desechar (obligatorio)
                  </label>
                  <input
                    type="text"
                    maxlength="255"
                    [value]="state(line.id).dispositionReason"
                    (input)="setDispositionReason(line.id, $event)"
                    [attr.data-testid]="'disposition_reason_' + line.id"
                    class="w-full px-2 py-2 text-sm border border-border rounded-md bg-surface text-text-primary"
                  />
                </div>
              }
            </div>
          }
        </div>
      }

      @if (errors().length > 0) {
        <div
          class="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 space-y-1"
          data-testid="partial-errors"
        >
          @for (e of errors(); track e) {
            <p class="flex items-start gap-1">
              <app-icon name="alert-triangle" [size]="12" class="mt-0.5 flex-shrink-0"></app-icon>
              <span>{{ e }}</span>
            </p>
          }
        </div>
      }

      <div class="rounded-lg border border-border bg-surface p-3 space-y-2">
        <div class="flex justify-between text-xs text-text-secondary">
          <span>Valor de lo no entregado</span>
          <strong class="text-text-primary">{{ undeliveredAmount() | currency }}</strong>
        </div>

        @if (isPrepaid()) {
          <p class="text-xs text-text-secondary">
            @if (cardDue() > 0) {
              La orden se cobra con datáfono: no hay nada que recaudar en la ruta.
            } @else {
              La orden ya está pagada: no hay nada que recaudar.
            }
          </p>
          @if (cardDue() === 0 && undeliveredAmount() > 0) {
            <p class="text-xs text-amber-700" data-testid="prepaid_refund_due">
              Hay {{ undeliveredAmount() | currency }} por devolver al cliente. Reembólsalo desde la orden: la bodega se ajusta al cerrar la ruta y no se repite.
            </p>
          }
        } @else {
          <p class="text-[11px] font-bold uppercase tracking-wide text-text-secondary">
            Recaudo
          </p>
          <label class="flex items-start gap-2 cursor-pointer select-none">
            <input
              type="radio"
              [name]="radioGroup"
              value="full"
              [checked]="effectiveMode() === 'full'"
              (change)="mode.set('full')"
              data-testid="mode_full"
              class="mt-0.5 h-4 w-4 text-primary-600"
            />
            <span class="text-sm text-text-primary">
              Recaudar total de la orden ({{ pendingNum() | currency }})
            </span>
          </label>
          @if (isCredit()) {
            <p class="text-xs text-text-secondary" data-testid="credit_full_only">
              Venta a crédito: se recauda el total de la orden. «Recaudar solo lo
              entregado» no aplica porque la cartera del cliente mantiene la deuda completa.
            </p>
          } @else {
            <label class="flex items-start gap-2 cursor-pointer select-none">
              <input
                type="radio"
                [name]="radioGroup"
                value="delivered_only"
                [checked]="mode() === 'delivered_only'"
                (change)="mode.set('delivered_only')"
                data-testid="mode_delivered_only"
                class="mt-0.5 h-4 w-4 text-primary-600"
              />
              <span class="text-sm text-text-primary">
                Recaudar solo lo entregado ({{ deliveredOnlyAmount() | currency }})
              </span>
            </label>
          }
          @if (customerCredit() > 0) {
            <p class="text-xs text-amber-700" data-testid="customer_credit_warning">
              El cliente ya pagó más de lo entregado: le quedan
              {{ customerCredit() | currency }} a favor. Vendix no los registra
              automáticamente; gestiona la devolución o el saldo a favor aparte.
            </p>
          }
        }
      </div>
    </div>
  `,
})
export class PartialDeliveryEditorComponent {
  readonly items = input.required<DispatchNoteItemSummary[]>();
  /** What is still owed on the stop (backend `pending_amount`). */
  readonly pendingAmount = input<number>(0);
  readonly isPrepaid = input<boolean>(false);
  /** «Por cobrar con datáfono» (0 when it does not apply): the order is not paid yet. */
  readonly cardDue = input<number>(0);
  /**
   * Credit sale (order `payment_form` '2'): the receivable already holds the
   * whole order, so only 'full' is offered (the backend rejects
   * 'delivered_only' for credit).
   */
  readonly isCredit = input<boolean>(false);

  readonly valueChange = output<PartialDeliveryValue>();

  readonly reasonOptions: ReadonlyArray<{ value: PartialItemReason; label: string }> = [
    { value: 'rejected_by_customer', label: 'Rechazado por el cliente' },
    { value: 'damaged', label: 'Dañado' },
    { value: 'wrong_item', label: 'Producto equivocado' },
    { value: 'other', label: 'Otro' },
  ];

  readonly dispositionOptions: ReadonlyArray<{ value: PartialItemDisposition; label: string }> = [
    { value: 'restock', label: 'Reintegrar al stock' },
    { value: 'discard', label: 'Desechar' },
  ];

  readonly mode = signal<PartialCollectionMode>('full');
  /** Unique radio group per editor instance (the scanner renders one per row). */
  readonly radioGroup = `partial-collection-mode-${++editorSeq}`;
  private readonly lines = signal<Record<number, LineState>>({});

  private static readonly EMPTY: LineState = {
    qty: 0,
    reason: 'rejected_by_customer',
    note: '',
    disposition: 'restock',
    dispositionReason: '',
    serials: [],
  };

  readonly pendingNum = computed(() =>
    fromCents(Math.max(toCents(this.pendingAmount()), 0)),
  );

  /**
   * Σ round(cents(line total) × undelivered / dispatched) — the same
   * integer-cents rounding the backend applies in `preparePartial`, so the expected
   * collection never differs by a cent (which would be a 400 mismatch).
   */
  readonly undeliveredAmount = computed(() => {
    let cents = 0;
    for (const line of this.items()) {
      const dispatched = Number(line.dispatched_quantity) || 0;
      const qty = this.state(line.id).qty;
      if (dispatched > 0 && qty > 0) {
        cents += Math.round((toCents(Number(line.total_price) || 0) * qty) / dispatched);
      }
    }
    return fromCents(cents);
  });

  readonly deliveredOnlyAmount = computed(() =>
    fromCents(Math.max(0, toCents(this.pendingNum()) - toCents(this.undeliveredAmount()))),
  );

  /** Collection mode actually applied: 'full' for prepaid and credit stops. */
  readonly effectiveMode = computed<PartialCollectionMode>(() =>
    this.isPrepaid() || this.isCredit() ? 'full' : this.mode(),
  );

  readonly expectedAmount = computed(() => {
    if (this.isPrepaid()) return 0;
    return this.effectiveMode() === 'full' ? this.pendingNum() : this.deliveredOnlyAmount();
  });

  /**
   * 'delivered_only' when the advance already exceeds the delivered value:
   * what the customer paid beyond it (not recorded automatically).
   */
  readonly customerCredit = computed(() => {
    if (this.effectiveMode() !== 'delivered_only') return 0;
    return fromCents(
      Math.max(0, toCents(this.undeliveredAmount()) - toCents(this.pendingNum())),
    );
  });

  readonly errors = computed<string[]>(() => {
    const errs: string[] = [];
    let totalUndelivered = 0;
    let totalDispatched = 0;
    for (const line of this.items()) {
      const dispatched = Number(line.dispatched_quantity) || 0;
      const s = this.state(line.id);
      totalDispatched += dispatched;
      totalUndelivered += s.qty;
      if (s.qty > dispatched) {
        errs.push(`${this.itemName(line)}: no puede superar lo despachado (${dispatched}).`);
      }
      if (this.asksSerials(line) && s.serials.length !== s.qty) {
        errs.push(`${this.itemName(line)}: elige ${s.qty} serial(es) no entregado(s).`);
      }
      if (s.qty > 0 && s.disposition === 'discard' && !s.dispositionReason.trim()) {
        errs.push(`${this.itemName(line)}: indica el motivo para desechar.`);
      }
    }
    if (totalUndelivered < 1) {
      errs.push('Marca al menos una unidad como no entregada.');
    } else if (totalUndelivered >= totalDispatched) {
      errs.push('Si no se entregó nada, registra la parada como rechazada.');
    }
    return errs;
  });

  readonly value = computed<PartialDeliveryValue>(() => {
    const partial_items: PartialStopItemDto[] = [];
    for (const line of this.items()) {
      const s = this.state(line.id);
      if (s.qty <= 0) continue;
      const dto: PartialStopItemDto = {
        dispatch_note_item_id: line.id,
        undelivered_quantity: s.qty,
        reason: s.reason,
        disposition: s.disposition,
      };
      if (s.note.trim()) dto.reason_note = s.note.trim();
      if (s.disposition === 'discard') dto.disposition_reason = s.dispositionReason.trim();
      if (this.asksSerials(line)) dto.serial_number_ids = s.serials;
      partial_items.push(dto);
    }
    return {
      partial_items,
      partial_collection_mode: this.effectiveMode(),
      undelivered_amount: this.undeliveredAmount(),
      expected_amount: this.expectedAmount(),
      valid: this.errors().length === 0,
    };
  });

  constructor() {
    effect(() => {
      const v = this.value();
      untracked(() => this.valueChange.emit(v));
    });
  }

  state(id: number): LineState {
    return this.lines()[id] ?? PartialDeliveryEditorComponent.EMPTY;
  }

  itemName(line: DispatchNoteItemSummary): string {
    const base = line.product?.name?.trim() || `Producto #${line.product_id}`;
    const variant = line.product_variant?.name?.trim() || line.product_variant?.sku?.trim();
    return variant ? `${base} · ${variant}` : base;
  }

  unitValue(line: DispatchNoteItemSummary): number {
    const dispatched = Number(line.dispatched_quantity) || 0;
    // What the customer pays per unit: with tax and discount, like the totals below.
    return dispatched > 0
      ? fromCents(Math.round(toCents(Number(line.total_price)) / dispatched))
      : Number(line.unit_price) || 0;
  }

  /** Part of a line with serials comes back: the user says which ones. */
  asksSerials(line: DispatchNoteItemSummary): boolean {
    const qty = this.state(line.id).qty;
    return qty > 0 && qty < (line.serials?.length ?? 0);
  }

  toggleSerial(id: number, serialId: number): void {
    const { serials } = this.state(id);
    this.patch(id, {
      serials: serials.includes(serialId)
        ? serials.filter((s) => s !== serialId)
        : [...serials, serialId],
    });
  }

  private patch(id: number, change: Partial<LineState>): void {
    this.lines.update((m) => ({ ...m, [id]: { ...this.state(id), ...change } }));
  }

  setQty(line: DispatchNoteItemSummary, event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    const qty = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    this.patch(line.id, { qty });
  }

  setReason(id: number, event: Event): void {
    this.patch(id, { reason: (event.target as HTMLSelectElement).value as PartialItemReason });
  }

  setNote(id: number, event: Event): void {
    this.patch(id, { note: (event.target as HTMLInputElement).value });
  }

  setDisposition(id: number, event: Event): void {
    this.patch(id, {
      disposition: (event.target as HTMLSelectElement).value as PartialItemDisposition,
    });
  }

  setDispositionReason(id: number, event: Event): void {
    this.patch(id, { dispositionReason: (event.target as HTMLInputElement).value });
  }

  /** Test/parent helper: set a line without a DOM event. */
  setLine(id: number, change: Partial<LineState>): void {
    this.patch(id, change);
  }
}
