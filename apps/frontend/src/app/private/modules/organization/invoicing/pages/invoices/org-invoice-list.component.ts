import { Component, DestroyRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { forkJoin } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  AlertBannerComponent,
  CardComponent,
  FilterConfig,
  FilterValues,
  ListSearchBarComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableAction,
  TableColumn,
} from '../../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import {
  fiscalStatusCells,
  toneClasses,
} from '../../../../store/invoicing/components/invoice-detail/invoice-fiscal-status.util';
import { NoteRefundQuestionComponent } from '../../../../store/invoicing/components/note-refund-question/note-refund-question.component';
import type {
  Invoice,
  NoteRefundAnswer,
  NoteRefundOption,
} from '../../../../store/invoicing/interfaces/invoice.interface';
import { OrgFiscalScopeSelectorComponent } from '../../../shared/components/org-fiscal-scope-selector.component';
import { OrgInvoiceCreateModalComponent } from '../../components/org-invoice-create-modal.component';
import {
  OrgInvoiceDetail,
  OrgInvoiceRow,
  OrgInvoiceSummary,
  OrgInvoicingService,
} from '../../services/org-invoicing.service';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

interface PageMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

@Component({
  selector: 'vendix-org-invoice-list',
  standalone: true,
  imports: [
    AlertBannerComponent,
    CardComponent,
    ListSearchBarComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    OrgFiscalScopeSelectorComponent,
    OrgInvoiceCreateModalComponent,
    NoteRefundQuestionComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <app-org-fiscal-scope-selector
        [selectedStoreId]="selectedStoreId()"
        [showHeader]="false"
        (storeChange)="onFiscalStoreChange($event)"
      />

      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          [title]="kindTitle()"
          [value]="summary()?.invoice_count || 0"
          smallText="Documentos fiscales"
          iconName="receipt"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        @if (kind === 'invoices') {
        <app-stats
          title="Facturado"
          [value]="formatMoney(summary()?.total_amount)"
          smallText="Emitidas, menos notas crédito"
          iconName="dollar-sign"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="loading()"
        />
        <app-stats
          title="IVA"
          [value]="formatMoney(summary()?.tax_amount)"
          smallText="Impuesto generado"
          iconName="percent"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="loading()"
        />
        <app-stats
          title="Retenciones"
          [value]="formatMoney(summary()?.withholding_amount)"
          smallText="Retenciones aplicadas"
          iconName="landmark"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="loading()"
        />
        }
      </div>

      @if (actionNotice(); as notice) {
        <p class="my-2 text-sm text-success" role="status" data-testid="org-invoice-notice">{{ notice }}</p>
      }

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar facturación">
          {{ msg }}
        </app-alert-banner>
      }

      <app-card [responsive]="true" [padding]="false">
        <app-list-search-bar
          [label]="listHeading()"
          placeholder="Buscar número, cliente o NIT..."
          (searchChange)="onSearch($event)"
          [filters]="filterConfigs"
          [filterValues]="filterValues()"
          [actions]="dropdownActions()"
          [isLoading]="loading()"
          triggerLabel="Filtros"
          triggerIcon="filter"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="clearFilters()"
          (actionClick)="onActionClick($event)"
        />

        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view
            [data]="invoices()"
            [columns]="tableColumns"
            [actions]="tableActions"
            [cardConfig]="cardConfig"
            [loading]="loading()"
            [sortable]="true"
            [emptyTitle]="emptyTitle()"
            [emptyMessage]="emptyTitle()"
            [emptyDescription]="emptyDescription()"
            emptyIcon="receipt"
            [showEmptyAction]="false"
            [showEmptyClearFilters]="hasActiveFilters() && !needsStore()"
            (rowClick)="selectInvoice($event)"
            (emptyClearFiltersClick)="clearFilters()"
          />

          @if (meta().totalPages > 1) {
            <div class="mt-4 flex justify-center border-t border-border pt-3">
              <app-pagination
                [currentPage]="meta().page"
                [totalPages]="meta().totalPages"
                [total]="meta().total"
                [limit]="meta().limit"
                infoStyle="none"
                (pageChange)="changePage($event)"
              />
            </div>
          }
        </div>
      </app-card>

      @if (selectedInvoice(); as invoice) {
        <app-card customClasses="mt-3">
          <div class="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
            <div>
              <h3 class="text-base font-semibold text-text-primary" data-testid="org-invoice-detail-number">
                {{ invoice.invoice_number }}
              </h3>
              <p class="text-sm text-text-secondary">
                {{ invoice.customer_name || 'Sin cliente' }}
                @if (invoice.customer_tax_id) {
                  · NIT {{ invoice.customer_tax_id }}
                }
              </p>
            </div>
            <div class="flex items-start gap-3 text-left md:text-right">
              <div>
                <p class="text-xs text-text-secondary">Total</p>
                <p class="text-lg font-semibold text-text-primary">
                  {{ formatMoney(invoice.total_amount) }}
                </p>
              </div>
              <button
                type="button"
                class="min-h-11 rounded-md border border-border px-3 text-sm text-text-secondary"
                (click)="closeDetail()"
              >
                Cerrar
              </button>
            </div>
          </div>
          <dl class="mt-4 grid grid-cols-1 gap-3 text-sm md:grid-cols-4">
            <div>
              <dt class="text-text-secondary">Fecha</dt>
              <dd class="font-medium text-text-primary">{{ formatDate(invoice.issue_date) }}</dd>
            </div>
            <div>
              <dt class="text-text-secondary">Tienda</dt>
              <dd class="font-medium text-text-primary">{{ invoice.store?.name || 'Organización' }}</dd>
            </div>
            <div>
              <dt class="text-text-secondary">Tipo</dt>
              <dd class="font-medium text-text-primary">{{ invoiceTypeLabel(invoice.invoice_type) }}</dd>
            </div>
            <div>
              <dt class="text-text-secondary">Resolución</dt>
              <dd class="font-medium text-text-primary">
                {{ invoice.resolution?.prefix || '—' }} {{ invoice.resolution?.resolution_number || '' }}
              </dd>
            </div>
            <div>
              <dt class="text-text-secondary">Estado</dt>
              <dd class="font-medium text-text-primary">{{ statusLabel(invoice.status) }}</dd>
            </div>
          </dl>

          @if (detailActions().length) {
            <div class="mt-4 flex flex-col gap-2" data-testid="org-invoice-detail-actions">
              @if (hasNoteActions()) {
                <label class="text-sm text-text-secondary">
                  Motivo de la nota (opcional)
                  <input
                    class="mt-1 min-h-11 w-full rounded-md border border-border px-3 text-sm"
                    [value]="noteReason()"
                    (input)="noteReason.set($any($event.target).value)"
                  />
                </label>
              }
              @if (refundOptions().length) {
                <vendix-note-refund-question
                  [options]="refundOptions()"
                  [fullInvoice]="true"
                  [(answers)]="refundAnswers"
                  [disabled]="!!actionBusy()"
                />
                <div class="flex flex-wrap gap-2">
                  <button
                    type="button"
                    class="min-h-11 rounded-md bg-primary px-3 text-sm font-medium text-[var(--color-text-on-primary)] disabled:opacity-60"
                    [disabled]="!!actionBusy() || !refundAnswers()"
                    (click)="submitAction('credit')"
                    data-testid="org-invoice-credit-confirm"
                  >
                    {{ actionBusy() ? 'Procesando…' : 'Crear nota crédito' }}
                  </button>
                  <button
                    type="button"
                    class="min-h-11 rounded-md border border-border px-3 text-sm text-text-secondary disabled:opacity-60"
                    [disabled]="!!actionBusy()"
                    (click)="clearRefundQuestion()"
                  >
                    Cancelar
                  </button>
                </div>
              } @else {
              <div class="flex flex-wrap gap-2">
                @for (a of detailActions(); track a.id) {
                  <button
                    type="button"
                    class="min-h-11 rounded-md border border-border px-3 text-sm font-medium text-text-primary disabled:opacity-60"
                    [disabled]="!!actionBusy()"
                    (click)="runDetailAction(a.id)"
                    [attr.data-testid]="'org-invoice-action-' + a.id"
                  >
                    {{ actionBusy() === a.id ? 'Procesando…' : a.label }}
                  </button>
                }
              </div>
              }
            </div>
          }
          @if (actionError(); as msg) {
            <p class="mt-2 text-sm text-error" role="alert" data-testid="org-invoice-action-error">{{ msg }}</p>
          }

          @if (detailLoading()) {
            <p class="mt-4 text-sm text-text-secondary" data-testid="org-invoice-detail-loading">
              Cargando el detalle fiscal...
            </p>
          } @else if (detailError(); as msg) {
            <p class="mt-4 text-sm text-error" role="alert">{{ msg }}</p>
          } @else if (detail(); as full) {
            <div class="mt-4 grid grid-cols-1 gap-3 md:grid-cols-4" data-testid="org-invoice-fiscal-status">
              @for (cell of fiscalCells(); track cell.label) {
                <div>
                  <p class="text-xs text-text-secondary">{{ cell.label }}</p>
                  <span
                    class="inline-flex rounded-full px-2 py-0.5 text-xs font-medium"
                    [class]="cellClasses(cell.tone)"
                    >{{ cell.text }}</span
                  >
                </div>
              }
            </div>

            <div class="mt-4 text-sm">
              <p class="text-text-secondary">CUFE / CUDE</p>
              <p class="break-all font-mono text-xs text-text-primary" data-testid="org-invoice-cufe">
                {{ full.cufe || 'Aún sin código: se genera al transmitir a la DIAN.' }}
              </p>
            </div>

            <div class="mt-4 flex flex-wrap items-center gap-3 text-sm">
              @if (full.pdf_url) {
                <button
                  type="button"
                  class="min-h-11 inline-flex items-center font-medium text-primary underline disabled:opacity-60"
                  [disabled]="pdfLoading()"
                  (click)="openPdf()"
                  data-testid="org-invoice-pdf"
                >
                  {{ pdfLoading() ? 'Abriendo PDF…' : 'Ver PDF' }}
                </button>
                @if (pdfError(); as pdfMsg) {
                  <span class="text-error" role="alert" data-testid="org-invoice-pdf-error">{{ pdfMsg }}</span>
                }
              } @else {
                <span class="text-text-secondary">PDF no disponible</span>
              }
              <span class="text-text-secondary" data-testid="org-invoice-xml">
                {{ full.xml_document ? 'XML firmado generado' : 'XML aún no generado' }}
              </span>
            </div>

            @if (full.invoice_items?.length) {
              <div class="mt-4 overflow-x-auto">
                <table class="w-full text-left text-sm" data-testid="org-invoice-items">
                  <thead class="text-xs text-text-secondary">
                    <tr>
                      <th class="py-1 pr-3">Concepto</th>
                      <th class="py-1 pr-3 text-right">Cantidad</th>
                      <th class="py-1 pr-3 text-right">Precio</th>
                      <th class="py-1 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (item of full.invoice_items; track item.id) {
                      <tr class="border-t border-border">
                        <td class="py-1 pr-3">{{ item.description }}</td>
                        <td class="py-1 pr-3 text-right">{{ item.quantity }}</td>
                        <td class="py-1 pr-3 text-right">{{ formatMoney(item.unit_price) }}</td>
                        <td class="py-1 text-right">{{ formatMoney(item.total_amount) }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            } @else {
              <p class="mt-4 text-sm text-text-secondary">Este documento no tiene líneas registradas.</p>
            }
          }
        </app-card>
      }

      <app-org-invoice-create-modal
        [isOpen]="createOpen()"
        (isOpenChange)="createOpen.set($event)"
        [mode]="createMode()"
        (created)="onCreated()"
      />
    </div>
  `,
})
export class OrgInvoiceListComponent {
  private readonly service = inject(OrgInvoicingService);
  private readonly auth = inject(AuthFacade);
  private readonly errors = inject(ApiErrorService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly currency = inject(CurrencyFormatService);

  readonly loading = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly selectedStoreId = signal<number | null>(null);
  readonly searchTerm = signal('');
  readonly filterValues = signal<FilterValues>({});
  readonly page = signal(1);
  readonly limit = signal(initialPageSize(25));
  readonly summary = signal<OrgInvoiceSummary | null>(null);
  readonly invoices = signal<OrgInvoiceRow[]>([]);
  readonly selectedInvoice = signal<OrgInvoiceRow | null>(null);
  readonly detail = signal<OrgInvoiceDetail | null>(null);
  readonly detailLoading = signal(false);
  readonly detailError = signal<string | null>(null);
  readonly pdfLoading = signal(false);
  readonly pdfError = signal<string | null>(null);
  private detailRequestId = 0;
  private readonly searchBar = viewChild(ListSearchBarComponent);

  /**
   * `notes` on the Notas tab (credit/debit notes), `support` on Documentos
   * soporte (D-04; operated from the organization since F7), `invoices` otherwise.
   */
  readonly kind: 'invoices' | 'notes' | 'support' =
    this.route.snapshot.data?.['documentKind'] === 'notes'
      ? 'notes'
      : this.route.snapshot.data?.['documentKind'] === 'support'
        ? 'support'
        : 'invoices';
  readonly kindTitle = computed(() =>
    this.kind === 'notes' ? 'Notas' : this.kind === 'support' ? 'Documentos soporte' : 'Facturas',
  );
  readonly listHeading = computed(() =>
    this.kind === 'notes'
      ? 'Notas crédito y débito'
      : this.kind === 'support'
        ? 'Documentos soporte y notas de ajuste'
        : 'Facturas fiscales',
  );
  /** F-13: under STORE with no store chosen the screen asks for one. */
  readonly needsStore = computed(
    () => this.requiresStoreSelector() && !this.selectedStoreId(),
  );
  readonly emptyTitle = computed(() =>
    this.needsStore()
      ? 'Selecciona una tienda'
      : this.kind === 'notes'
        ? 'Sin notas'
        : this.kind === 'support'
          ? 'Sin documentos soporte'
          : 'Sin facturas',
  );
  readonly emptyDescription = computed(() =>
    this.needsStore()
      ? 'Elige un establecimiento para ver sus documentos fiscales.'
      : this.kind === 'notes'
        ? 'No hay notas para el alcance fiscal seleccionado.'
        : this.kind === 'support'
          ? 'No hay documentos soporte para el alcance fiscal seleccionado.'
          : 'No hay facturas para el alcance fiscal seleccionado.',
  );
  readonly fiscalCells = computed(() => {
    const full = this.detail();
    return full ? fiscalStatusCells(full as unknown as Invoice) : [];
  });
  readonly meta = signal<PageMeta>({ total: 0, page: 1, limit: initialPageSize(25), totalPages: 1 });

  readonly requiresStoreSelector = computed(() => this.auth.fiscalScope() === 'STORE');

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'draft', label: 'Borrador' },
        { value: 'validated', label: 'Validada' },
        { value: 'sent', label: 'Enviada' },
        { value: 'accepted', label: 'Aceptada' },
        { value: 'rejected', label: 'Rechazada' },
        { value: 'cancelled', label: 'Cancelada' },
        { value: 'voided', label: 'Anulada' },
      ],
    },
    {
      key: 'invoice_type',
      label: 'Tipo',
      type: 'select',
      options:
        this.kind === 'notes'
          ? [
              { value: 'credit_note', label: 'Nota crédito' },
              { value: 'debit_note', label: 'Nota débito' },
            ]
          : this.kind === 'support'
            ? [
                { value: 'support_document', label: 'Documento soporte' },
                { value: 'support_adjustment_note', label: 'Nota de ajuste' },
              ]
            : [
              { value: '', label: 'Todos' },
              { value: 'sales_invoice', label: 'Venta' },
              { value: 'purchase_invoice', label: 'Compra' },
              { value: 'credit_note', label: 'Nota crédito' },
              { value: 'debit_note', label: 'Nota débito' },
              { value: 'export_invoice', label: 'Exportación' },
            ],
    },
  ];

  /** F7a (F7-R9): `organization:invoicing:write` operates; reading never does. */
  readonly canWrite = computed(() => this.auth.hasPermission('organization:invoicing:write'));
  /** F7a: the create modal is open (`invoice` or `support` per tab). */
  readonly createOpen = signal(false);
  readonly createMode = computed<'invoice' | 'support'>(() =>
    this.kind === 'support' ? 'support' : 'invoice',
  );
  readonly actionBusy = signal<string | null>(null);
  readonly actionError = signal<string | null>(null);
  readonly actionNotice = signal<string | null>(null);
  readonly noteReason = signal('');
  /** QUI-1370: refunds the open sale already has, once «Nota crédito» is chosen. */
  readonly refundOptions = signal<NoteRefundOption[]>([]);
  readonly refundAnswers = signal<NoteRefundAnswer[] | null>(null);

  readonly dropdownActions = computed(() => [
    ...(this.canWrite() && this.kind !== 'notes'
      ? [
          {
            label: this.kind === 'support' ? 'Nuevo documento soporte' : 'Nueva factura',
            icon: 'plus',
            action: 'create',
            variant: 'primary' as const,
          },
        ]
      : []),
    { label: 'Resoluciones', icon: 'hash', action: 'resolutions', variant: 'outline' as const },
    { label: 'Configurar DIAN', icon: 'settings', action: 'dian-config', variant: 'outline' as const },
  ]);

  /** Operations on the open document, by its status (store state machine). */
  readonly detailActions = computed(() => {
    const doc = this.detail() ?? this.selectedInvoice();
    if (!doc || !this.canWrite()) return [] as Array<{ id: string; label: string }>;
    const actions: Array<{ id: string; label: string }> = [];
    if (doc.status === 'draft' || doc.status === 'validated') {
      actions.push({ id: 'send', label: 'Enviar a la DIAN' });
    }
    if (doc.status === 'sent') {
      actions.push({ id: 'accept', label: 'Aceptar' }, { id: 'reject', label: 'Rechazar' });
    }
    const invoiceLike = ['sales_invoice', 'export_invoice'].includes(String(doc.invoice_type));
    if (invoiceLike && (doc.status === 'sent' || doc.status === 'accepted')) {
      actions.push(
        { id: 'credit', label: 'Nota crédito' },
        { id: 'debit', label: 'Nota débito' },
      );
    }
    return actions;
  });
  readonly hasNoteActions = computed(() => this.detailActions().some((a) => a.id === 'credit'));

  readonly tableActions: TableAction[] = [
    {
      label: 'Ver detalle',
      icon: 'eye',
      variant: 'primary',
      action: (row: OrgInvoiceRow) => this.selectInvoice(row),
    },
  ];

  readonly tableColumns: TableColumn[] = [
    { key: 'invoice_number', label: 'Número', sortable: true, priority: 1 },
    {
      key: 'invoice_type',
      label: 'Tipo',
      priority: 2,
      transform: (value) => this.invoiceTypeLabel(String(value || '')),
    },
    {
      key: 'customer_name',
      label: 'Cliente',
      priority: 1,
      defaultValue: 'Sin cliente',
    },
    {
      key: 'store.name',
      label: 'Tienda',
      priority: 3,
      defaultValue: 'Organización',
    },
    {
      key: 'issue_date',
      label: 'Fecha',
      align: 'center',
      priority: 2,
      transform: (value) => this.formatDate(value),
    },
    {
      key: 'total_amount',
      label: 'Total',
      align: 'right',
      sortable: true,
      priority: 1,
      transform: (value) => this.formatMoney(value),
    },
    {
      key: 'status',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badgeConfig: {
        type: 'status',
        colorMap: {
          draft: 'default',
          validated: 'info',
          sent: 'info',
          accepted: 'success',
          rejected: 'danger',
          cancelled: 'warn',
          voided: 'default',
        },
      },
      transform: (value) => this.statusLabel(String(value || '')),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'invoice_number',
    subtitleTransform: (item) => item?.customer_name || 'Sin cliente',
    avatarFallbackIcon: 'receipt',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: {
      type: 'status',
      colorMap: {
        draft: 'default',
        validated: 'info',
        sent: 'info',
        accepted: 'success',
        rejected: 'danger',
        cancelled: 'warn',
        voided: 'default',
      },
    },
    badgeTransform: (value) => this.statusLabel(String(value || '')),
    footerKey: 'total_amount',
    footerLabel: 'Total',
    footerStyle: 'prominent',
    footerTransform: (value) => this.formatMoney(value),
    detailKeys: [
      { key: 'issue_date', label: 'Fecha', icon: 'calendar', transform: (value) => this.formatDate(value) },
      { key: 'store.name', label: 'Tienda', icon: 'store', transform: (value) => value || 'Organización' },
      { key: 'invoice_type', label: 'Tipo', icon: 'file-text', transform: (value) => this.invoiceTypeLabel(String(value || '')) },
    ],
  };

  constructor() {
    this.currency.loadCurrency();
    // F-13: the search box mirrors the URL term (also when it is cleared).
    effect(() => {
      const bar = this.searchBar();
      const term = this.searchTerm();
      bar?.setSearch(term);
    });
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const storeId = params.get('store_id');
        const page = Number(params.get('page') || 1);
        const status = params.get('status') || '';
        const invoiceType = params.get('invoice_type') || '';
        const search = params.get('search') || '';

        this.selectedStoreId.set(storeId ? Number(storeId) : null);
        this.page.set(Number.isFinite(page) && page > 0 ? page : 1);
        this.searchTerm.set(search);
        this.filterValues.set({
          ...(status ? { status } : {}),
          ...(invoiceType ? { invoice_type: invoiceType } : {}),
        });
        this.loadData();
      });
  }

  onFiscalStoreChange(storeId: number | null): void {
    if (storeId === this.selectedStoreId()) return;
    this.updateQuery({ store_id: storeId || null, page: 1 });
  }

  onSearch(search: string): void {
    this.searchTerm.set(search);
    this.updateQuery({ search: search || null, page: 1 });
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set({ ...values });
    this.updateQuery({
      status: (values['status'] as string) || null,
      invoice_type: (values['invoice_type'] as string) || null,
      page: 1,
    });
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.searchBar()?.clearSearch();
    this.filterValues.set({});
    this.updateQuery({ search: null, status: null, invoice_type: null, page: 1 });
  }

  changePage(page: number): void {
    this.updateQuery({ page });
  }

  onActionClick(action: string): void {
    if (action === 'create') {
      this.createOpen.set(true);
      return;
    }
    this.router.navigate([`../${action}`], {
      relativeTo: this.route,
      queryParamsHandling: 'preserve',
    });
  }

  selectInvoice(invoice: OrgInvoiceRow): void {
    this.clearRefundQuestion();
    this.selectedInvoice.set(invoice);
    this.detail.set(null);
    this.pdfError.set(null);
    this.detailError.set(null);
    this.detailLoading.set(true);
    const requestId = ++this.detailRequestId;
    const storeId = invoice.store?.id ?? this.selectedStoreId();
    this.service
      .getInvoice(invoice.id, storeId ? { store_id: storeId } : undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (requestId !== this.detailRequestId) return;
          this.detail.set(res.data ?? null);
          this.detailLoading.set(false);
        },
        error: (err) => {
          if (requestId !== this.detailRequestId) return;
          this.detailError.set(
            this.errors.humanize(err, 'No se pudo cargar el detalle fiscal del documento.'),
          );
          this.detailLoading.set(false);
        },
      });
  }

  /**
   * P1-1: `pdf_url` is the S3 key, not a URL. Ask the backend for a signed URL
   * and open it; the key never goes into the page.
   */
  openPdf(): void {
    const invoice = this.detail();
    if (!invoice || this.pdfLoading()) return;
    this.pdfLoading.set(true);
    this.pdfError.set(null);
    const storeId = invoice.store?.id ?? this.selectedStoreId();
    this.service
      .getInvoicePdfUrl(invoice.id, storeId ? { store_id: storeId } : undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.pdfLoading.set(false);
          const url = res.data?.url;
          if (!url) {
            this.pdfError.set('No se pudo abrir el PDF de la factura.');
            return;
          }
          const popup = window.open(url, '_blank');
          if (popup) {
            popup.opener = null;
          } else {
            this.pdfError.set(
              'El navegador bloqueó la ventana del PDF. Permite las ventanas emergentes para este sitio.',
            );
          }
        },
        error: (err) => {
          this.pdfLoading.set(false);
          this.pdfError.set(this.errors.humanize(err, 'No se pudo abrir el PDF de la factura.'));
        },
      });
  }

  /** F7a: a document created from the organization opens in the list. */
  onCreated(): void {
    this.actionNotice.set(
      this.kind === 'support' ? 'Documento soporte creado.' : 'Factura creada.',
    );
    this.loadData();
  }

  /**
   * F7a: runs an operation on the open document. The API resolves the
   * document's store and judges the plan of THAT store (R5, R9); a refusal
   * keeps the document as it was and shows the reason in Spanish.
   */
  runDetailAction(action: string): void {
    const doc = this.detail() ?? this.selectedInvoice();
    if (!doc || this.actionBusy()) return;
    if (action === 'credit') this.askRefunds(doc.id);
    else this.submitAction(action);
  }

  submitAction(action: string): void {
    const doc = this.detail() ?? this.selectedInvoice();
    if (!doc || this.actionBusy()) return;
    const answers = action === 'credit' ? this.refundAnswers() : null;
    const reason = this.noteReason().trim();
    const request =
      action === 'send'
        ? this.service.sendInvoice(doc.id)
        : action === 'accept' || action === 'reject'
          ? this.service.respondInvoice(doc.id, action)
          : this.service.createNote(doc.id, action === 'credit' ? 'credit' : 'debit', {
              ...(reason ? { reason } : {}),
              ...(answers ? { refund_answers: answers } : {}),
            });
    const done: Record<string, string> = {
      send: 'Documento enviado a la DIAN.',
      accept: 'Factura aceptada.',
      reject: 'Factura rechazada.',
      credit: 'Nota crédito creada; la encuentras en «Notas».',
      debit: 'Nota débito creada; la encuentras en «Notas».',
    };
    this.actionBusy.set(action);
    this.actionError.set(null);
    this.actionNotice.set(null);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.actionBusy.set(null);
        this.actionNotice.set(done[action] ?? 'Listo.');
        this.noteReason.set('');
        const row = this.selectedInvoice();
        if (row) this.selectInvoice(row);
        this.loadData();
      },
      error: (err) => {
        this.actionBusy.set(null);
        this.actionError.set(this.errors.humanize(err, 'No se pudo completar la operación.'));
        // The refunds changed: the next click reads them again.
        if (err?.error?.error_code === 'INVOICING_NOTE_REFUND_001') this.clearRefundQuestion();
      },
    });
  }

  /** QUI-1370: without refunds the note is created right away, as before. */
  private askRefunds(invoiceId: number): void {
    this.actionBusy.set('credit');
    this.actionError.set(null);
    this.actionNotice.set(null);
    this.service
      .getRefundOptions(invoiceId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.actionBusy.set(null);
          if (this.selectedInvoice()?.id !== invoiceId) return;
          const options = res.data ?? [];
          if (options.length) this.refundOptions.set(options);
          else this.submitAction('credit');
        },
        error: (err) => {
          this.actionBusy.set(null);
          this.actionError.set(
            this.errors.humanize(err, 'No se pudieron consultar los reembolsos de la venta.'),
          );
        },
      });
  }

  clearRefundQuestion(): void {
    this.refundOptions.set([]);
    this.refundAnswers.set(null);
  }

  closeDetail(): void {
    this.clearRefundQuestion();
    this.detailRequestId++;
    this.selectedInvoice.set(null);
    this.detail.set(null);
    this.detailLoading.set(false);
  }

  cellClasses(tone: Parameters<typeof toneClasses>[0]): string {
    return toneClasses(tone);
  }

  hasActiveFilters(): boolean {
    return !!(
      this.searchTerm() ||
      this.filterValues()['status'] ||
      this.filterValues()['invoice_type']
    );
  }

  formatMoney(value: string | number | null | undefined): string {
    return this.currency.format(Number(value || 0));
  }

  formatDate(value: string | null | undefined): string {
    return value ? formatDateOnlyUTC(value) : '-';
  }

  statusLabel(status: string): string {
    const labels: Record<string, string> = {
      draft: 'Borrador',
      validated: 'Validada',
      sent: 'Enviada',
      accepted: 'Aceptada',
      rejected: 'Rechazada',
      cancelled: 'Cancelada',
      voided: 'Anulada',
    };
    return labels[status] || status || '-';
  }

  invoiceTypeLabel(type: string): string {
    const labels: Record<string, string> = {
      sales_invoice: 'Venta',
      purchase_invoice: 'Compra',
      credit_note: 'Nota crédito',
      debit_note: 'Nota débito',
      export_invoice: 'Exportación',
      support_document: 'Documento soporte',
      support_adjustment_note: 'Nota de ajuste',
    };
    return labels[type] || type || '-';
  }

  private loadData(): void {
    if (this.requiresStoreSelector() && !this.selectedStoreId()) {
      this.loading.set(false);
      this.summary.set(null);
      this.invoices.set([]);
      this.meta.set({ total: 0, page: 1, limit: this.limit(), totalPages: 1 });
      return;
    }

    const query = this.buildQuery();
    this.loading.set(true);
    this.errorMessage.set(null);

    forkJoin({
      summary: this.service.getSummary(query),
      invoices: this.service.getInvoices(query),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ summary, invoices }) => {
          this.summary.set(summary.data ?? null);
          this.invoices.set(invoices.data ?? []);
          this.meta.set(this.normalizeMeta(invoices.meta));
          this.loading.set(false);
        },
        error: (err) => {
          this.errorMessage.set(
            this.errors.humanize(err, 'No se pudo cargar la información de facturación.'),
          );
          this.invoices.set([]);
          this.loading.set(false);
        },
      });
  }

  private buildQuery(): Record<string, string | number> {
    return {
      page: this.page(),
      limit: this.limit(),
      ...(this.selectedStoreId() ? { store_id: this.selectedStoreId()! } : {}),
      ...(this.searchTerm() ? { search: this.searchTerm() } : {}),
      ...(this.filterValues()['status'] ? { status: this.filterValues()['status'] as string } : {}),
      ...(this.kind === 'notes'
        ? { invoice_type: (this.filterValues()['invoice_type'] as string) || 'credit_note' }
        : this.kind === 'support'
          ? { invoice_type: (this.filterValues()['invoice_type'] as string) || 'support_document' }
          : this.filterValues()['invoice_type']
          ? { invoice_type: this.filterValues()['invoice_type'] as string }
          : {}),
    };
  }

  private normalizeMeta(meta?: {
    total?: number;
    page?: number;
    limit?: number;
    totalPages?: number;
    total_pages?: number;
  }): PageMeta {
    const total = Number(meta?.total || 0);
    const limit = Number(meta?.limit || this.limit());
    const page = Number(meta?.page || this.page());
    const totalPages = Number(meta?.totalPages || meta?.total_pages || Math.max(1, Math.ceil(total / limit)));
    return { total, page, limit, totalPages };
  }

  private updateQuery(queryParams: Record<string, string | number | null>): void {
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams,
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }
}
