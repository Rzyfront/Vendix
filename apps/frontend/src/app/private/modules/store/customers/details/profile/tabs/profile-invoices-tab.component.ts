import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import {
  BadgeComponent,
  IconComponent,
  PaginationComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import type { BadgeVariant } from '../../../../../../../shared/components';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import { CustomerSectionComponent, CustomerSectionEmptyComponent } from '../../../components/customer-section/customer-section.component';
import { InvoicingService } from '../../../../invoicing/services/invoicing.service';
import type {
  Invoice,
  InvoiceStatus,
  InvoiceType,
  QueryInvoiceDto,
} from '../../../../invoicing/interfaces/invoice.interface';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';

/** The backend accepts `customer_id`, the shared query type does not declare it. */
type CustomerInvoiceQuery = QueryInvoiceDto & { customer_id: number };

const INVOICE_STATUS_LABELS: Record<InvoiceStatus, string> = {
  draft: 'Borrador',
  validated: 'Validada',
  sent: 'Enviada',
  accepted: 'Aceptada',
  rejected: 'Rechazada',
  cancelled: 'Cancelada',
  voided: 'Anulada',
};

const INVOICE_TYPE_LABELS: Record<InvoiceType, string> = {
  sales_invoice: 'Factura de venta',
  purchase_invoice: 'Factura de compra',
  credit_note: 'Nota crédito',
  debit_note: 'Nota débito',
  export_invoice: 'Factura de exportación',
};

/** «Facturas» tab of the customer profile: compact paginated invoice list. */
@Component({
  selector: 'app-customer-profile-invoices-tab',
  standalone: true,
  imports: [
    RouterLink,
    CurrencyPipe,
    BadgeComponent,
    IconComponent,
    PaginationComponent,
    SpinnerComponent,
    CustomerSectionComponent,
    CustomerSectionEmptyComponent,
  ],
  template: `
    <app-customer-section title="Facturas" icon="file-text">
      @if (!canRead()) {
        <app-customer-section-empty icon="file-text" text="No tienes acceso a facturación."></app-customer-section-empty>
      } @else if (loading()) {
        <div class="flex justify-center py-6"><app-spinner></app-spinner></div>
      } @else if (error()) {
        <div class="p-3 rounded-xl border border-error/25 bg-error/10 text-error text-sm">
          {{ error() }}
        </div>
      } @else if (invoices().length === 0) {
        <app-customer-section-empty icon="file-text" text="Este cliente aún no tiene facturas."></app-customer-section-empty>
      } @else {
        <ul class="flex flex-col">
          @for (invoice of invoices(); track invoice.id) {
            <li class="border-b border-border last:border-b-0">
              <a
                routerLink="/admin/invoicing/invoices"
                [queryParams]="{ invoiceId: invoice.id }"
                class="flex items-center justify-between gap-3 py-3 hover:bg-background rounded-md px-1"
              >
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-sm font-semibold text-text-primary">
                      {{ invoice.invoice_number || 'Borrador' }}
                    </span>
                    <app-badge size="xs" [variant]="statusVariant(invoice.status)">
                      {{ statusLabel(invoice.status) }}
                    </app-badge>
                  </div>
                  <p class="text-xs text-text-secondary">
                    {{ typeLabel(invoice.invoice_type) }} · {{ formatDate(invoice.issue_date) }}
                  </p>
                </div>
                <div class="flex flex-shrink-0 items-center gap-2">
                  <span class="text-sm font-bold text-text-primary">{{ invoice.total_amount | currency }}</span>
                  <app-icon name="chevron-right" [size]="14" class="text-muted"></app-icon>
                </div>
              </a>
            </li>
          }
        </ul>
        @if (totalPages() > 1) {
          <div class="mt-4 flex justify-center">
            <app-pagination
              [currentPage]="page()"
              [totalPages]="totalPages()"
              [total]="total()"
              [limit]="limit"
              infoStyle="page"
              (pageChange)="onPageChange($event)"
            ></app-pagination>
          </div>
        }
      }
    </app-customer-section>
  `,
})
export class ProfileInvoicesTabComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly invoicing = inject(InvoicingService);
  private readonly auth = inject(AuthFacade);

  readonly customerId = input.required<number>();

  readonly limit = initialPageSize(10);
  readonly invoices = signal<Invoice[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly page = signal(1);
  readonly total = signal(0);
  readonly totalPages = signal(0);

  readonly canRead = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('invoicing:read'),
  );

  constructor() {
    effect(() => {
      this.customerId();
      const canRead = this.canRead();
      untracked(() => {
        this.page.set(1);
        if (canRead) this.load();
      });
    });
  }

  /** Only the latest page request may write state (H15). */
  private loadSeq = 0;

  load(): void {
    const seq = ++this.loadSeq;
    const query: CustomerInvoiceQuery = {
      customer_id: this.customerId(),
      page: this.page(),
      limit: this.limit,
    };
    this.loading.set(true);
    this.error.set(null);
    this.invoicing
      .getInvoices(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (seq !== this.loadSeq) return;
          this.invoices.set(res.data ?? []);
          this.total.set(res.meta?.total ?? 0);
          this.totalPages.set(res.meta?.totalPages ?? 0);
          this.loading.set(false);
        },
        error: () => {
          if (seq !== this.loadSeq) return;
          this.invoices.set([]);
          this.error.set('No se pudieron cargar las facturas.');
          this.loading.set(false);
        },
      });
  }

  onPageChange(page: number): void {
    this.page.set(page);
    this.load();
  }

  statusLabel(status: InvoiceStatus): string {
    return INVOICE_STATUS_LABELS[status] ?? status;
  }

  typeLabel(type: InvoiceType): string {
    return INVOICE_TYPE_LABELS[type] ?? type;
  }

  statusVariant(status: InvoiceStatus): BadgeVariant {
    switch (status) {
      case 'accepted':
        return 'success';
      case 'rejected':
      case 'cancelled':
      case 'voided':
        return 'error';
      case 'validated':
      case 'sent':
        return 'info';
      default:
        return 'neutral';
    }
  }

  formatDate(value: string | null | undefined): string {
    if (!value) return '';
    try {
      return formatDateOnlyUTC(value);
    } catch {
      return String(value);
    }
  }
}
