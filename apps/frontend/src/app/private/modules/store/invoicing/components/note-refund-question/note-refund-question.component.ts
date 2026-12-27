import { ChangeDetectionStrategy, Component, computed, inject, input, model } from '@angular/core';

import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { formatStoreDate } from '../../../../../../shared/utils/date.util';
import { NoteRefundAnswer, NoteRefundOption } from '../../interfaces/invoice.interface';

/**
 * QUI-1370 — refunds the sale already has: does this credit note include any?
 *
 * `answers` is `null` until the person chooses. «Es otra devolución» is an
 * answer too: every refund with `is_included: false`.
 */
@Component({
  selector: 'vendix-note-refund-question',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <fieldset class="min-w-0" [disabled]="disabled()" data-testid="note-refund-question">
      <legend class="mb-1.5 text-xs font-medium text-text-secondary">
        @if (fullInvoice()) {
          Esta nota es por el total de la factura. Marca los reembolsos que incluye; para otra
          devolución, crea una nota parcial desde la tienda.
        } @else {
          Esta venta ya tiene reembolsos. ¿La nota incluye alguno?
        }
      </legend>
      <div class="divide-y divide-border rounded-lg border border-border bg-[var(--color-surface)]">
        @for (row of rows(); track row.id) {
          <label class="flex min-h-11 cursor-pointer items-start gap-3 px-3 py-2">
            <input
              type="checkbox"
              class="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-primary)]"
              [checked]="row.included"
              [attr.data-testid]="'note-refund-' + row.id"
              (change)="toggle(row.id)"
            />
            <span class="min-w-0 flex-1">
              <span class="flex flex-wrap justify-between gap-x-3 text-sm font-medium text-text-primary">
                <span>{{ row.title }}</span>
                <span>{{ row.amount }}</span>
              </span>
              @if (row.products) {
                <span class="block break-words text-xs text-text-secondary">{{ row.products }}</span>
              }
              @if (row.included_in) {
                <span class="block text-xs text-warning">Ya está en la nota {{ row.included_in }}</span>
              }
            </span>
          </label>
        }
        @if (!fullInvoice()) {
          <label class="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2">
            <input
              type="checkbox"
              class="h-5 w-5 shrink-0 accent-[var(--color-primary)]"
              [checked]="isOther()"
              data-testid="note-refund-other"
              (change)="toggleOther()"
            />
            <span class="text-sm font-medium text-text-primary">Es otra devolución</span>
          </label>
        }
      </div>
    </fieldset>
  `,
})
export class NoteRefundQuestionComponent {
  private readonly currency = inject(CurrencyFormatService);
  private readonly settings = inject(StoreSettingsFacade);

  readonly options = input.required<readonly NoteRefundOption[]>();
  readonly disabled = input(false);
  /** The note can only be for the whole invoice: it cannot be another return. */
  readonly fullInvoice = input(false);
  readonly answers = model<NoteRefundAnswer[] | null>(null);

  private readonly included = computed(
    () => new Set((this.answers() ?? []).filter((row) => row.is_included).map((row) => row.refund_id)),
  );
  readonly isOther = computed(() => this.answers() !== null && this.included().size === 0);

  readonly rows = computed(() =>
    this.options().map((option) => ({
      id: option.id,
      included: this.included().has(option.id),
      included_in: option.included_in,
      title: option.created_at
        ? 'Reembolso del ' + formatStoreDate(option.created_at, this.settings.timezone())
        : 'Reembolso #' + option.id,
      amount: this.currency.format(Number(option.amount) || 0),
      products: option.items.map((item) => item.quantity + ' × ' + item.product_name).join(', '),
    })),
  );

  toggle(refund_id: number): void {
    const next = new Set(this.included());
    if (!next.delete(refund_id)) next.add(refund_id);
    this.answers.set(next.size ? this.answerWith(next) : null);
  }

  toggleOther(): void {
    this.answers.set(this.isOther() ? null : this.answerWith(new Set()));
  }

  private answerWith(included: ReadonlySet<number>): NoteRefundAnswer[] {
    return this.options().map(({ id }) => ({ refund_id: id, is_included: included.has(id) }));
  }
}
