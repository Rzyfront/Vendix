import {
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  CardComponent,
  DialogService,
  DropdownAction,
  EmptyStateComponent,
  ListSearchBarComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../shared/components/index';
import { EMBEDDED_FRAME } from '../../../../../../shared/components/sticky-header/embedded-frame.token';

import {
  TaxCategory,
  TaxCategoryQuery,
  taxFiscalLabel,
  TaxCategoryStats,
  taxIsActive,
  taxIsInclusive,
  taxRatePercent,
} from '../../interfaces';
import { TaxesService } from '../../services';
import { taxErrorView } from '../../services/tax-request-error';
import type { ApiErrorView } from '../../../../../../core/utils/api-error-view';
import { TaxFormModalComponent } from '../../components/tax-form-modal/tax-form-modal.component';
import { ReferenceDocumentsCardComponent } from '../../components/reference-documents-card/reference-documents-card.component';
import { TaxExcelModalComponent } from '../../../products/components/tax-excel-modal/tax-excel-modal.component';
import { TAXES_API_CONFIG } from '../../services/taxes-api.token';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { OrgFiscalScopeSelectorComponent } from '../../../../organization/shared/components/org-fiscal-scope-selector.component';
import { OrgFiscalSetupNoticeComponent } from '../../../../organization/shared/components/org-fiscal-setup-notice.component';
import { FiscalModuleNoticeComponent } from '../../../../../../shared/components/fiscal-module-notice/fiscal-module-notice.component';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

type TaxesStats = TaxCategoryStats;

/**
 * Lista admin de impuestos (tax_categories). Espejo de
 * `PriceTiersListPageComponent` con el contrato real de `/store/taxes`:
 * sin caché, sin filtro de estado/tipo en servidor (el backend solo honra
 * `page/limit/search` en v1) y envelope con `meta` plana.
 */
@Component({
  selector: 'app-taxes-list-page',
  standalone: true,
  imports: [
    OrgFiscalScopeSelectorComponent,
    OrgFiscalSetupNoticeComponent,
    FiscalModuleNoticeComponent,
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    TaxFormModalComponent,
    TaxExcelModalComponent,
    ReferenceDocumentsCardComponent,
  ],
  templateUrl: './taxes-list-page.component.html',
  styleUrl: './taxes-list-page.component.scss',
})
export class TaxesListPageComponent implements OnInit {
  private readonly taxesService = inject(TaxesService);
  private readonly toastService = inject(ToastService);
  private readonly dialogService = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly auth = inject(AuthFacade);
  /** `true` when the screen is mounted without any write API (config flag). */
  readonly readOnly = inject(TAXES_API_CONFIG).readOnly;
  readonly isOrganization = inject(TAXES_API_CONFIG).scope === 'organization';

  /**
   * F7-R18: from the organization every write action depends on the exact
   * seed permission; the store panel keeps its previous behavior (no check).
   */
  readonly canCreate = computed(
    () =>
      !this.readOnly &&
      (!this.isOrganization || this.auth.hasPermission('organization:taxes:create')),
  );
  readonly canUpdate = computed(
    () =>
      !this.readOnly &&
      (!this.isOrganization || this.auth.hasPermission('organization:taxes:update')),
  );
  readonly canDelete = computed(
    () =>
      !this.readOnly &&
      (!this.isOrganization || this.auth.hasPermission('organization:taxes:delete')),
  );

  /**
   * T37.5: the accountant approves product taxes but has no product list, so
   * the Excel lives here too. Store panel only: it works on store products.
   */
  readonly canUseTaxExcel = computed(
    () =>
      !this.readOnly &&
      !this.isOrganization &&
      (this.auth.isOwner() ||
        this.auth.hasPermission('store:products:taxes:approve')),
  );
  readonly taxExcelOpen = signal(false);

  readonly taxes = signal<TaxCategory[]>([]);
  readonly stats = signal<TaxesStats>({
    total: 0,
    active: 0,
    iva: 0,
    inc: 0,
    exempt: 0,
    inclusive: 0,
  });

  readonly filters = signal({ page: 1, limit: initialPageSize(10) });
  readonly totalItems = signal(0);
  readonly isLoading = signal(false);
  /** Fallo de la última carga de la lista (`null` = cargó bien). */
  readonly loadError = signal<ApiErrorView | null>(null);

  readonly searchTerm = signal('');
  /** FQ5 (RQ5.8): `true` = la lista muestra las categorías archivadas. */
  readonly showArchived = signal(false);

  /** Modal crear/editar: `null` = creación. */
  readonly modalOpen = signal(false);
  readonly editingTax = signal<TaxCategory | null>(null);

  readonly totalPages = computed(
    () => Math.ceil(this.totalItems() / this.filters().limit) || 1,
  );

  readonly fiscalSummary = computed(() => {
    const s = this.stats();
    return `${s.inc} INC · ${s.exempt} exentos`;
  });

  readonly dropdownActions = computed<DropdownAction[]>(() => {
    const actions: DropdownAction[] = [
      { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    ];
    if (this.readOnly) return actions;
    actions.push(
      this.showArchived()
        ? { label: 'Ver activos', icon: 'list', action: 'toggle-archived' }
        : { label: 'Ver archivados', icon: 'archive', action: 'toggle-archived' },
    );
    if (this.canUseTaxExcel()) {
      actions.push({
        label: 'Impuestos por Excel',
        icon: 'percent',
        action: 'tax-excel',
      });
    }
    if (this.canCreate()) {
      actions.push(
        { label: 'Cargar impuestos base', icon: 'download', action: 'seed' },
        { label: 'Nuevo impuesto de venta', icon: 'plus', action: 'create', variant: 'primary' },
      );
    }
    return actions;
  });

  /** Inside Facturación «Acciones» already creates; one button is enough. */
  private readonly embedded = inject(EMBEDDED_FRAME, { optional: true }) === true;

  /** Header actions: none when the user cannot create. */
  readonly headerActions = computed(() =>
    this.canCreate() && !this.embedded
      ? [{ id: 'create', label: 'Nuevo impuesto de venta', icon: 'plus', variant: 'primary' as const }]
      : [],
  );

  readonly tableColumns: TableColumn[] = [
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    {
      key: 'tax_type',
      label: 'Tipo fiscal',
      priority: 1,
      width: '170px',
      transform: (value: string | null) => taxFiscalLabel(value),
    },
    {
      key: 'rate',
      label: 'Tasa %',
      priority: 1,
      width: '100px',
      transform: (_value: unknown, item?: TaxCategory) => {
        const percent = item ? taxRatePercent(item) : null;
        return percent == null ? '—' : `${percent}%`;
      },
    },
    {
      key: 'is_inclusive',
      label: 'Incluido/Agregado',
      priority: 2,
      width: '150px',
      transform: (_value: unknown, item?: TaxCategory) =>
        item && taxIsInclusive(item) ? 'Incluido' : 'Agregado',
    },
    {
      key: 'is_active',
      label: 'Estado',
      priority: 1,
      transform: (_value: unknown, item?: TaxCategory) =>
        !item || taxIsActive(item) ? 'Activa' : 'Inactiva',
      badge: true,
      badgeConfig: { type: 'status' },
    },
  ];

  readonly tableActions = computed<TableAction[]>(() => {
    const actions: TableAction[] = [];
    if (this.readOnly) return actions;
    if (this.showArchived()) {
      if (this.canUpdate()) {
        actions.push({
          label: 'Restaurar',
          icon: 'rotate-ccw',
          variant: 'info',
          action: (item: TaxCategory) => this.restoreTax(item),
        });
      }
      return actions;
    }
    if (this.canUpdate()) {
      actions.push({
        label: 'Editar',
        icon: 'edit',
        variant: 'info',
        action: (item: TaxCategory) => this.editTax(item),
      });
    }
    if (this.canDelete()) {
      actions.push({
        label: 'Archivar',
        icon: 'archive',
        variant: 'danger',
        action: (item: TaxCategory) => this.confirmDelete(item),
      });
    }
    return actions;
  });

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'description',
    avatarFallbackIcon: 'receipt',
    avatarShape: 'square',
    badgeKey: 'tax_type',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (val: string | null) => taxFiscalLabel(val),
    detailKeys: [
      {
        key: 'rate',
        label: 'Tasa',
        icon: 'percent',
        transform: (_v: unknown, item?: TaxCategory) => {
          const percent = item ? taxRatePercent(item) : null;
          return percent == null ? '—' : `${percent}%`;
        },
      },
      {
        key: 'is_inclusive',
        label: 'Precio',
        icon: 'tag',
        transform: (_v: unknown, item?: TaxCategory) =>
          item && taxIsInclusive(item) ? 'Incluido' : 'Agregado',
      },
      {
        key: 'is_active',
        label: 'Estado',
        icon: 'check-circle',
        transform: (_v: unknown, item?: TaxCategory) =>
          !item || taxIsActive(item) ? 'Activa' : 'Inactiva',
      },
    ],
  };

  ngOnInit(): void {
    // Organization panel: the establishment selector emits first (a store
    // under fiscal_scope STORE, null for the NIT) and that loads the list.
    if (this.isOrganization) return;
    this.loadTaxes();
  }

  /**
   * F6 (B1 of the verifier): under fiscal_scope STORE the organization reads
   * the taxes of one store (`organization/taxes` answers TAX_STORE_REQUIRED
   * without it when there are several); under ORGANIZATION, the NIT's (null).
   */
  readonly selectedStoreId = signal<number | null>(null);

  onFiscalStoreChange(storeId: number | null): void {
    this.selectedStoreId.set(storeId);
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.loadTaxes();
  }

  loadTaxes(): void {
    this.isLoading.set(true);
    this.loadError.set(null);

    const query: TaxCategoryQuery = {
      page: this.filters().page,
      limit: this.filters().limit,
      status: this.showArchived() ? 'inactive' : 'active',
      ...(this.isOrganization && this.selectedStoreId() ? { store_id: this.selectedStoreId()! } : {}),
    };
    if (this.searchTerm()) {
      query.search = this.searchTerm();
    }

    this.taxesService
      .listPaginated(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const data = response.data ?? [];
          this.taxes.set(data);
          this.totalItems.set(response.meta?.total ?? data.length);
          this.loadStats();
          this.isLoading.set(false);
        },
        error: (error) => {
          // La carga falló: se muestra el error con «Reintentar», nunca «No tienes impuestos».
          this.loadError.set(taxErrorView(error, 'Error al cargar los impuestos'));
          this.taxes.set([]);
          this.isLoading.set(false);
        },
      });
  }

  /** KPIs from the backend: they count every category, not just this page. */
  private loadStats(): void {
    const storeId = this.isOrganization ? this.selectedStoreId() ?? undefined : undefined;
    this.taxesService
      .getStats(storeId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stats) => this.stats.set(stats),
        // The list already loaded; a KPI failure must not hide it.
        error: () => undefined,
      });
  }

  onSearch(term: string): void {
    this.searchTerm.set(term);
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.loadTaxes();
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.loadTaxes();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.loadTaxes();
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        if (this.canCreate()) this.createTax();
        break;
      case 'seed':
        if (this.canCreate()) this.seedDefaults();
        break;
      case 'tax-excel':
        if (this.canUseTaxExcel()) this.taxExcelOpen.set(true);
        break;
      case 'toggle-archived':
        if (this.readOnly) break;
        this.showArchived.update((value) => !value);
        this.filters.update((f) => ({ ...f, page: 1 }));
        this.loadTaxes();
        break;
      case 'refresh':
        this.loadTaxes();
        break;
    }
  }

  createTax(): void {
    this.editingTax.set(null);
    this.modalOpen.set(true);
  }

  editTax(tax: TaxCategory): void {
    this.editingTax.set(tax);
    this.modalOpen.set(true);
  }

  onRowClick(tax: TaxCategory): void {
    if (!this.canUpdate() || this.showArchived()) return;
    this.editTax(tax);
  }

  onSaved(): void {
    this.modalOpen.set(false);
    this.loadTaxes();
  }

  seedDefaults(): void {
    this.isLoading.set(true);
    this.taxesService
      .seedDefault(false, this.isOrganization ? this.selectedStoreId() : null)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          const created = (result as { categories_processed?: number } | null)
            ?.categories_processed;
          if (created === 0) {
            this.toastService.info(
              'No se creó ningún impuesto base: tu RUT no te declara responsable de IVA ni de INC. Revisa tu configuración fiscal.',
              undefined,
              6000,
            );
          } else {
            this.toastService.success('Impuestos base cargados según tu RUT');
          }
          this.filters.update((f) => ({ ...f, page: 1 }));
          this.loadTaxes();
        },
        error: (error) => {
          this.showError(error, 'Error al cargar los impuestos base');
          this.isLoading.set(false);
        },
      });
  }

  confirmDelete(tax: TaxCategory): void {
    this.dialogService
      .confirm({
        title: 'Archivar impuesto de venta',
        message: `¿Archivar "${tax.name}"? Dejará de ofrecerse al asignar impuestos; los productos que ya lo tienen siguen cobrándolo igual. Puedes restaurarlo desde «Ver archivados».`,
        confirmText: 'Archivar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      })
      .then((confirmed) => {
        if (confirmed) {
          this.deleteTax(tax);
        }
      });
  }

  private deleteTax(tax: TaxCategory): void {
    this.taxesService
      .remove(tax.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Impuesto archivado correctamente');
          this.loadTaxes();
        },
        error: (error) => {
          this.showError(error, 'Error al archivar el impuesto');
        },
      });
  }

  restoreTax(tax: TaxCategory): void {
    if (!this.canUpdate()) return;
    this.taxesService
      .restore(tax.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success(`«${tax.name}» volvió al catálogo activo`);
          this.loadTaxes();
        },
        error: (error) => this.showError(error, 'Error al restaurar el impuesto'),
      });
  }

  get hasFilters(): boolean {
    return this.searchTerm().length > 0;
  }

  /** Toast rojo con el mensaje real, su acción y, en 5xx, el número de soporte. */
  private showError(error: unknown, fallback: string): void {
    const view = taxErrorView(error, fallback);
    const action = view.suggestedAction;
    this.toastService.error(view.message, {
      action: action
        ? {
            label: action.label,
            onClick: () => void this.router.navigateByUrl(action.route),
          }
        : undefined,
      requestId: view.requestId ?? undefined,
    });
  }

  /** Qué estado vacío pintar: fallo de carga, filtro sin resultados o lista vacía. */
  readonly emptyMode = computed<'empty' | 'filtered' | 'error'>(() =>
    this.loadError() ? 'error' : this.searchTerm().length > 0 ? 'filtered' : 'empty',
  );

  getEmptyStateTitle(): string {
    if (this.showArchived() && !this.hasFilters) return 'No tienes impuestos archivados';
    return this.hasFilters
      ? 'Ningún impuesto coincide con tu búsqueda'
      : this.isOrganization
        ? 'La organización no tiene impuestos registrados'
        : 'No tienes impuestos registrados';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Ajusta la búsqueda para encontrar impuestos.'
      : this.readOnly
        ? 'Aquí verás las categorías de impuesto de la organización (IVA, INC, exentos) en cuanto se registren.'
        : 'Carga los impuestos colombianos base o crea el primero manualmente.';
  }
}
