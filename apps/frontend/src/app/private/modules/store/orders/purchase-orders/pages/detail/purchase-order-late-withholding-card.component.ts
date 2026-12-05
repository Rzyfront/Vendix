import { Component, DestroyRef, computed, effect, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import type { BadgeVariant } from '../../../../../../../shared/components/badge/badge.component';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { WithholdingTaxService } from '../../../../withholding-tax/services/withholding-tax.service';
import type {
  LateWithholding,
  LateWithholdingAction,
  LateWithholdingStatus,
} from '../../../../withholding-tax/interfaces/withholding.interface';

const STATUS_LABELS: Record<LateWithholdingStatus, string> = {
  pending: 'Pendiente',
  applied: 'Descontada de un pago',
  deferred: 'Se descontará del próximo pago',
  absorbed: 'Asumida como gasto',
  not_applicable: 'No aplica',
};

const STATUS_VARIANTS: Record<LateWithholdingStatus, BadgeVariant> = {
  pending: 'warning',
  applied: 'success',
  deferred: 'info',
  absorbed: 'neutral',
  not_applicable: 'neutral',
};

const ACTION_LABELS: Record<LateWithholdingAction, string> = {
  defer: 'Descontar del próximo pago',
  absorb: 'Asumirla como gasto',
  not_applicable: 'Marcar «no aplica»',
};

/**
 * R9 · DT-76 — «Retención pendiente» en el detalle de la orden de compra.
 *
 * Con saldo por pagar la retención se descuenta sola en el próximo pago; con
 * la compra ya pagada el contador elige una de las tres salidas. Se oculta si
 * la compra no tiene retención tardía o si el usuario no puede ver retenciones.
 */
@Component({
  selector: 'app-purchase-order-late-withholding-card',
  standalone: true,
  imports: [CardComponent, BadgeComponent, ButtonComponent, CurrencyPipe],
  template: `
    @if (rows().length > 0) {
      <app-card>
        <h2 class="text-xs font-bold text-text-primary uppercase tracking-wider mb-3">Retención pendiente</h2>
        <div class="space-y-2">
          @for (row of rows(); track row.id) {
            <div class="border border-border rounded-lg p-2.5 space-y-2" data-testid="po-late-withholding">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <p class="text-sm font-semibold text-text-primary">Retención en la fuente {{ row.year }}</p>
                  <p class="text-xs text-text-secondary">Base {{ row.base_amount | currency }}</p>
                </div>
                @if (row.amount !== null) {
                  <span class="text-sm font-bold text-primary shrink-0" data-testid="po-late-withholding-amount">{{ row.amount | currency }}</span>
                }
              </div>

              <app-badge size="xs" [variant]="row.statusVariant">{{ row.statusLabel }}</app-badge>

              <p class="text-xs text-text-secondary" role="note" data-testid="po-late-withholding-hint">{{ row.hint }}</p>

              @if (row.resolution_note) {
                <p class="text-xs text-text-secondary">Motivo: {{ row.resolution_note }}</p>
              }

              @if (row.actions.length > 0) {
                @if (askingNoteFor() === row.id) {
                  <label class="block text-xs font-medium text-text-primary" [attr.for]="'late-note-' + row.id">¿Por qué no aplica?</label>
                  <textarea
                    [id]="'late-note-' + row.id"
                    class="w-full rounded-lg border border-border p-2 text-sm"
                    rows="2"
                    maxlength="500"
                    [value]="note()"
                    (input)="note.set($any($event.target).value)"
                  ></textarea>
                  <div class="flex flex-wrap gap-2">
                    <app-button size="sm" variant="primary" [disabled]="saving() || note().trim().length === 0" [loading]="saving()" (clicked)="resolve(row.id, 'not_applicable')">
                      Guardar «no aplica»
                    </app-button>
                    <app-button size="sm" variant="outline" [disabled]="saving()" (clicked)="askingNoteFor.set(null)">Cancelar</app-button>
                  </div>
                } @else {
                  <div class="flex flex-wrap gap-2">
                    @for (action of row.actions; track action.value) {
                      <app-button
                        size="sm"
                        [variant]="action.value === 'not_applicable' ? 'outline' : 'secondary'"
                        [disabled]="saving()"
                        [attr.data-testid]="'po-late-withholding-' + action.value"
                        (clicked)="onAction(row.id, action.value)"
                      >
                        {{ action.label }}
                      </app-button>
                    }
                  </div>
                }
              }
            </div>
          }
        </div>
      </app-card>
    }
  `,
})
export class PurchaseOrderLateWithholdingCardComponent {
  private readonly service = inject(WithholdingTaxService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly purchaseOrderId = input.required<number>();
  /** Cambia cada vez que la página relee la OC (p. ej. tras un pago). */
  readonly version = input<unknown>(null);

  readonly items = signal<LateWithholding[]>([]);
  readonly saving = signal(false);
  readonly askingNoteFor = signal<number | null>(null);
  readonly note = signal('');

  readonly rows = computed(() =>
    this.items().map((row) => ({
      ...row,
      amount: row.withholding_amount ?? row.estimated_amount,
      statusLabel: STATUS_LABELS[row.status] ?? row.status,
      statusVariant: STATUS_VARIANTS[row.status] ?? 'neutral',
      hint: this.hint(row),
      actions: row.actions_available.map((value) => ({ value, label: ACTION_LABELS[value] })),
    })),
  );

  constructor() {
    effect(() => {
      const id = this.purchaseOrderId();
      this.version();
      this.load(id);
    });
  }

  private hint(row: LateWithholding): string {
    if (row.status === 'pending') {
      if (row.estimated_amount === null) {
        return `Aún no está disponible la UVT ${row.year}: la retención se calcula sola cuando se publique.`;
      }
      return row.purchase_balance > 0
        ? 'La compra tiene saldo por pagar: se descontará sola en el próximo pago.'
        : 'La compra ya está pagada. Elige qué hacer con esta retención.';
    }
    if (row.status === 'deferred') {
      return 'Se descontará del próximo pago a este proveedor.';
    }
    return '';
  }

  private load(id: number): void {
    this.service
      .getLateWithholdings(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => this.items.set(rows),
        // Sin permiso de retenciones o con error: la tarjeta no se muestra.
        error: () => this.items.set([]),
      });
  }

  onAction(id: number, action: LateWithholdingAction): void {
    if (action === 'not_applicable') {
      this.note.set('');
      this.askingNoteFor.set(id);
      return;
    }
    this.resolve(id, action);
  }

  resolve(id: number, action: LateWithholdingAction): void {
    const note = action === 'not_applicable' ? this.note().trim() : undefined;
    this.saving.set(true);
    this.service
      .resolveLateWithholding(id, action, note)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (row) => {
          this.saving.set(false);
          this.askingNoteFor.set(null);
          this.items.update((rows) => rows.map((r) => (r.id === row.id ? row : r)));
          this.toast.success(STATUS_LABELS[row.status]);
        },
        error: (error) => {
          this.saving.set(false);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }
}
