import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { toApiErrorView } from '../../../../../../core/utils/api-error-view';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { FiscalEstablishmentDocumentsComponent } from '../../../../../../shared/components/dian/fiscal-establishment/fiscal-establishment-documents.component';
import {
  FISCAL_AXIS_LABELS,
  addressLine,
  fiscalStatusView,
} from '../../../../../../shared/components/dian/fiscal-establishment/fiscal-establishment.util';
import {
  DianConfigApiService,
  type StoreEstablishmentResponse,
} from '../../../../../../shared/services/dian';

/**
 * QUI-1451 · Como encargado de una tienda cuyo NIT lleva la organización, veo
 * mi facturación en solo lectura y qué le falta, sin botones que no me sirven.
 */
@Component({
  selector: 'app-managed-invoicing',
  standalone: true,
  imports: [
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    FiscalEstablishmentDocumentsComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-card [responsive]="true">
      <div class="flex flex-col gap-4" data-testid="managed-invoicing">
        <div>
          <h2 class="text-base font-semibold text-text-primary">
            Tu facturación la administra la organización
          </h2>
          @if (data()?.establishment; as store) {
            <p class="text-sm text-text-secondary">{{ store.store_name }} · {{ address(store) }}</p>
          }
        </div>

        @if (error(); as message) {
          <div class="flex flex-wrap items-center gap-3" role="alert">
            <p class="text-sm text-error">{{ message }}</p>
            <app-button size="sm" variant="outline" customClasses="min-h-11" (clicked)="load()">
              Reintentar
            </app-button>
          </div>
        } @else if (!data()) {
          <p class="text-sm text-text-secondary" role="status">Cargando tu facturación…</p>
        } @else {
          @if (data()?.establishment; as store) {
            <app-fiscal-establishment-documents
              [documents]="store.documents"
              [organization]="data()!.documents"
            />
          }
          @if (payroll(); as nomina) {
            <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <span class="text-sm font-semibold text-text-primary">{{ nomina.label }}</span>
              <app-badge [variant]="nomina.view.variant" size="xs">{{ nomina.view.label }}</app-badge>
            </div>
          }
          <p class="text-sm text-text-secondary" data-testid="managed-invoicing-help">
            {{
              pending()
                ? 'Pídele a quien administra la organización que lo complete en Facturación, Establecimientos.'
                : 'No te falta nada.'
            }}
          </p>
        }
      </div>
    </app-card>
  `,
})
export class ManagedInvoicingComponent {
  private readonly api = inject(DianConfigApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly data = signal<StoreEstablishmentResponse | null>(null);
  readonly error = signal<string | null>(null);
  readonly address = addressLine;

  readonly payroll = computed(() => {
    const document = this.data()?.documents.find((item) => item.axis === 'payroll');
    return document
      ? { label: FISCAL_AXIS_LABELS.payroll, view: fiscalStatusView(document) }
      : null;
  });

  /** Algo le impide emitir, o la factura saldría sin su dirección. */
  readonly pending = computed(() => {
    const data = this.data();
    return (
      !data?.establishment?.address ||
      data.establishment.documents.some((document) => !document.can_issue) ||
      data.documents.some((document) => document.status !== 'enabled')
    );
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.error.set(null);
    this.api
      .getOwnEstablishment()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.data.set(response.data ?? null),
        error: (error: unknown) =>
          this.error.set(
            toApiErrorView(error, 'No pudimos leer tu facturación.').message,
          ),
      });
  }
}
