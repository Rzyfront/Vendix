import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import type {
  EstablishmentDocument,
  FiscalDocumentStatus,
} from '../../../services/dian';
import { BadgeComponent } from '../../badge/badge.component';
import {
  FISCAL_AXIS_LABELS,
  missingFor,
  needsNumbering,
  numberingLine,
} from './fiscal-establishment.util';

/**
 * QUI-1451 · Numeración de una tienda por documento y qué le falta. La usan la
 * lista de la organización y la vista de solo lectura de la tienda.
 */
@Component({
  selector: 'app-fiscal-establishment-documents',
  standalone: true,
  imports: [BadgeComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ul class="flex flex-col divide-y divide-border">
      @for (row of rows(); track row.axis) {
        <li
          class="flex flex-col gap-1 py-3 first:pt-0 last:pb-0"
          [attr.data-testid]="'establishment-' + row.axis"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-sm font-semibold text-text-primary">{{ row.label }}</span>
            <app-badge [variant]="row.can_issue ? 'success' : 'warning'" size="xs">
              {{ row.can_issue ? 'Ya puede emitir' : 'No puede emitir' }}
            </app-badge>
          </div>
          @if (row.numbering) {
            <p class="text-sm text-text-secondary break-words">{{ row.numbering }}</p>
          }
          @if (row.shared) {
            <p class="text-xs text-text-secondary">Compartida con {{ row.shared }}</p>
          }
          @if (row.missing) {
            <p class="text-sm text-text-primary">{{ row.missing }}</p>
          }
          @if (row.link; as params) {
            <a
              routerLink="/admin/invoicing/resolutions"
              [queryParams]="params"
              class="inline-flex min-h-11 items-center self-start text-sm font-medium text-primary underline"
              >Asignar numeración</a
            >
          }
        </li>
      }
    </ul>
  `,
})
export class FiscalEstablishmentDocumentsComponent {
  readonly documents = input.required<EstablishmentDocument[]>();
  readonly organization = input.required<FiscalDocumentStatus[]>();
  /** Tienda a la que se le asigna numeración. Sin ella es solo lectura. */
  readonly assignTo = input<number | null>(null);

  readonly rows = computed(() =>
    this.documents().map((document) => ({
      axis: document.axis,
      label: FISCAL_AXIS_LABELS[document.axis],
      can_issue: document.can_issue,
      numbering: document.numbering ? numberingLine(document.numbering) : null,
      shared: document.numbering?.shared_with.join(', ') || null,
      missing: missingFor(document, this.organization()),
      link:
        this.assignTo() !== null && needsNumbering(document)
          ? {
              create: document.document_type,
              establishment_store_id: this.assignTo(),
            }
          : null,
    })),
  );
}
