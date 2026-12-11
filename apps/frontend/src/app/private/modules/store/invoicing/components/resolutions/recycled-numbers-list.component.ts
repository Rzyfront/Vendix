import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import type {
  RecycledNumber,
  RecycledNumberReason,
  RecycledNumberStatus,
} from '../../services/invoicing.service';

export const RECYCLED_REASON_LABELS: Readonly<Record<RecycledNumberReason, string>> = {
  document_creation_failed: 'Falló la creación del documento',
  draft_deleted: 'Borrador eliminado',
  cancelled_before_send: 'Descartado sin enviar',
  dian_rejected_voided: 'Rechazo DIAN anulado',
  discarded_dian_unknown: 'Descartado sin respuesta cierta de la DIAN',
  dian_duplicate_number: 'La DIAN ya tenía este número',
};

export const RECYCLED_STATUS_LABELS: Readonly<Record<RecycledNumberStatus, string>> = {
  available: 'Disponible',
  reused: 'Reutilizado',
  unrecoverable: 'No recuperable',
  pending_review: 'En revisión manual',
  burned: 'Quemado (no se reutiliza)',
};

/** «Liberado el … por … · Documento original #… · Reusado en #…». */
function auditLine(n: RecycledNumber): string {
  const who =
    n.released_by === 'user' && n.released_by_user_id != null
      ? `usuario #${n.released_by_user_id}`
      : 'el sistema';
  const parts = [`Liberado el ${formatDateOnlyUTC(n.released_at)} por ${who}`];
  if (n.source_document_id != null) parts.push(`Documento original #${n.source_document_id}`);
  if (n.reused_by_document_id != null) parts.push(`Reusado en #${n.reused_by_document_id}`);
  return parts.join(' · ');
}

/**
 * Discreet, read-only, collapsible list of released invoice numbers
 * («Números liberados»). Collapsed by default.
 */
@Component({
  selector: 'vendix-recycled-numbers-list',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="rounded-xl border border-border bg-surface px-3 py-2 md:px-4"
      aria-label="Números liberados"
    >
      <button
        type="button"
        class="flex w-full items-center justify-between gap-2 text-sm font-semibold text-text-primary"
        [attr.aria-expanded]="open()"
        (click)="open.set(!open())"
      >
        <span class="flex items-center gap-2">
          <app-icon name="hash" [size]="16"></app-icon>
          Números liberados ({{ items().length }})
        </span>
        <app-icon [name]="open() ? 'chevron-up' : 'chevron-down'" [size]="16"></app-icon>
      </button>

      @if (open()) {
        @if (loading()) {
          <p class="mt-2 text-xs text-text-secondary">Cargando números liberados...</p>
        } @else if (rows().length === 0) {
          <p class="mt-2 text-xs text-text-secondary">No hay números liberados.</p>
        } @else {
          <ul class="mt-2 divide-y divide-border">
            @for (row of rows(); track row.id) {
              <li class="flex flex-col gap-0.5 py-2 md:flex-row md:items-center md:gap-4">
                <span class="w-40 shrink-0 text-sm font-semibold text-text-primary">
                  {{ row.invoice_number }}
                </span>
                <span class="min-w-0 flex-1 text-[11px] text-text-secondary">
                  {{ row.reason }} · {{ row.audit }}
                </span>
                <span class="text-xs font-medium text-text-secondary">{{ row.status }}</span>
              </li>
            }
          </ul>
        }
      }
    </section>
  `,
})
export class RecycledNumbersListComponent {
  readonly items = input<RecycledNumber[]>([]);
  readonly loading = input<boolean>(false);
  readonly open = signal(false);

  readonly rows = computed(() =>
    this.items().map((n) => ({
      id: n.id,
      invoice_number: n.invoice_number,
      reason: RECYCLED_REASON_LABELS[n.reason] ?? n.reason,
      status: RECYCLED_STATUS_LABELS[n.status] ?? n.status,
      audit: auditLine(n),
    })),
  );
}
