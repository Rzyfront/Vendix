import { Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  SelectorComponent,
  ToastService,
} from '../../../../../../../shared/components';
import type { SelectorOption } from '../../../../../../../shared/components';
import { ApiErrorService } from '../../../../../../../core/services/api-error.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { WithholdingCertificateData } from '../../../../../store/withholding-tax/interfaces/withholding.interface';
import { WithholdingCertificatePrintService } from '../../../../../store/withholding-tax/services/withholding-certificate-print.service';
import { formatRatePercent } from '../../../../../store/withholding-tax/utils/withholding-rate.util';
import {
  OrgInventoryService,
  OrgSupplierRow,
} from '../../../../inventory/services/org-inventory.service';
import { OrgWithholdingTaxService } from '../services/org-withholding-tax.service';

const MONTHS = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

/**
 * Organization "Certificados" tab: art. 381 ET certificate of the withholdings
 * PRACTICED on a supplier (suffered withholdings are never certified here).
 */
@Component({
  selector: 'app-org-withholding-certificates',
  standalone: true,
  imports: [FormsModule, AlertBannerComponent, ButtonComponent, IconComponent, SelectorComponent],
  template: `
    <div class="bg-[var(--color-surface)] rounded-lg shadow">
      <div class="p-4 border-b border-border space-y-3">
        <div>
          <h2 class="text-lg font-semibold text-text-primary">Certificados de retención practicada</h2>
          <p class="text-xs text-text-secondary">
            Elige el proveedor y el año gravable para generar el certificado.
          </p>
        </div>
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <app-selector
            label="Proveedor"
            size="sm"
            placeholder="Seleccionar proveedor..."
            [options]="supplierOptions()"
            [ngModel]="supplierId()"
            (ngModelChange)="onSupplierChange($event)"
          ></app-selector>
          <app-selector
            label="Año gravable"
            size="sm"
            [options]="yearOptions"
            [ngModel]="year()"
            (ngModelChange)="onYearChange($event)"
          ></app-selector>
        </div>
      </div>

      <div class="p-4">
        @if (loadError(); as msg) {
          <app-alert-banner variant="danger" icon="alert-triangle" heading="No se pudo generar el certificado">
            {{ msg }}
          </app-alert-banner>
        } @else if (certificate(); as cert) {
          <div class="flex items-start justify-between mb-4">
            <div>
              <h3 class="text-base font-bold text-text-primary uppercase">Certificado de Retención en la Fuente</h3>
              <p class="text-sm text-text-secondary">Año Gravable {{ cert.year }} · Art. 381 Estatuto Tributario</p>
              <p class="mt-2 text-sm font-semibold text-text-primary">{{ cert.supplier_name }}</p>
              @if (cert.supplier_nit) {
                <p class="text-sm text-text-secondary">NIT/CC: {{ cert.supplier_nit }}</p>
              }
            </div>
            <app-button variant="primary" size="sm" (clicked)="print()">
              <app-icon name="printer" [size]="16" slot="icon"></app-icon>
              Imprimir
            </app-button>
          </div>
          <div class="overflow-x-auto border border-border rounded-lg">
            <table class="min-w-full divide-y divide-[var(--color-border)]">
              <thead class="bg-[var(--color-surface-secondary)]">
                <tr>
                  <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase">Mes</th>
                  <th class="px-4 py-3 text-left text-xs font-medium text-text-secondary uppercase">Concepto</th>
                  <th class="px-4 py-3 text-right text-xs font-medium text-text-secondary uppercase">Base</th>
                  <th class="px-4 py-3 text-right text-xs font-medium text-text-secondary uppercase">Tarifa</th>
                  <th class="px-4 py-3 text-right text-xs font-medium text-text-secondary uppercase">Retenido</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-[var(--color-border)]">
                @for (row of cert.monthly_breakdown; track $index) {
                  <tr>
                    <td class="px-4 py-3 text-sm">{{ monthLabel(row.month) }}</td>
                    <td class="px-4 py-3 text-sm">{{ row.concept }}</td>
                    <td class="px-4 py-3 text-sm text-right font-mono">{{ formatCurrency(row.base) }}</td>
                    <td class="px-4 py-3 text-sm text-right">{{ formatRate(row.rate) }}</td>
                    <td class="px-4 py-3 text-sm text-right font-mono font-semibold">{{ formatCurrency(row.amount) }}</td>
                  </tr>
                } @empty {
                  <tr>
                    <td colspan="5" class="px-4 py-8 text-center text-sm text-text-secondary">
                      Sin retenciones practicadas a este proveedor en {{ cert.year }}
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @else {
          <p class="py-8 text-center text-sm text-text-secondary">
            Selecciona un proveedor para ver su certificado.
          </p>
        }
      </div>
    </div>
  `,
})
export class OrgWithholdingCertificatesComponent {
  private readonly service = inject(OrgWithholdingTaxService);
  private readonly inventory = inject(OrgInventoryService);
  private readonly printService = inject(WithholdingCertificatePrintService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** Optional `store_id` scope synced from the shell. */
  readonly storeId = input<string | null>(null);

  readonly suppliers = signal<OrgSupplierRow[]>([]);
  readonly supplierId = signal<number | ''>('');
  readonly year = signal(new Date().getFullYear());
  readonly certificate = signal<WithholdingCertificateData | null>(null);
  readonly loadError = signal<string | null>(null);

  readonly supplierOptions = computed<SelectorOption[]>(() =>
    this.suppliers().map((s) => ({
      value: s.id,
      label: s.tax_id ? `${s.name} (${s.tax_id})` : s.name,
    })),
  );

  readonly yearOptions: SelectorOption[] = Array.from({ length: 6 }, (_, i) => {
    const y = new Date().getFullYear() - i;
    return { value: y, label: String(y) };
  });

  constructor() {
    this.inventory
      .getSuppliers({ limit: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.suppliers.set(res?.data ?? []),
        error: (err) =>
          this.loadError.set(
            this.errors.humanize(err, 'No se pudieron cargar los proveedores.'),
          ),
      });
  }

  onSupplierChange(value: number | ''): void {
    this.supplierId.set(value);
    this.load();
  }

  onYearChange(value: number): void {
    this.year.set(Number(value));
    this.load();
  }

  private load(): void {
    const supplier = this.supplierId();
    this.loadError.set(null);
    if (supplier === '') {
      this.certificate.set(null);
      return;
    }
    const storeId = this.storeId();
    this.service
      .getCertificate(Number(supplier), this.year(), storeId ? { store_id: storeId } : undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.certificate.set(res?.data ?? null),
        error: (err) => {
          this.certificate.set(null);
          this.loadError.set(this.errors.humanize(err, 'No se pudo generar el certificado.'));
        },
      });
  }

  print(): void {
    const cert = this.certificate();
    if (!cert) return;
    this.printService.printCertificate(cert).catch(() =>
      this.toast.error('No se pudo imprimir el certificado'),
    );
  }

  monthLabel(month: number): string {
    return MONTHS[month - 1] || String(month);
  }

  formatCurrency(value: number): string {
    return this.currency.format(Number(value) || 0);
  }

  formatRate(rate: number): string {
    return formatRatePercent(rate);
  }
}
