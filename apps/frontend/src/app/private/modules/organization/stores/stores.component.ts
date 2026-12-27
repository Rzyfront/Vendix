import {Component,
  OnInit,
  inject,
  signal,
  model,
  computed,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';

import {
  ReactiveFormsModule,
  FormBuilder,
  FormGroup,
  Validators} from '@angular/forms';

import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';

import {
  StoreListItem,
  StoreQueryDto,
  Store,
  StoreFilters,
  StoreType,
  OrganizationProfitLossSummary} from './interfaces/store.interface';
import { OrganizationStoresService } from './services/organization-stores.service';
import { storeCardSubtitle } from './utils/store-card-subtitle.util';
import {
  buildStoreUpdatePayload,
  StoreEditFormValue,
} from './utils/store-update-payload.util';
import {
  buildBalanceSubText,
  buildGananciasSubText,
  buildGastosSubText,
  buildIncompleteCostText,
  buildIngresosSubText,
  hasIncompleteCost as hasIncompleteCostFn} from '../../store/dashboard/utils/profit-loss-cards.util';
import {
  PERIOD_PRESET_OPTIONS,
  getPeriodComparisonLabel,
  getPeriodPresetLabel,
  validateCustomRange} from '../../store/dashboard/utils/dashboard-period.util';

// Import new components
import {
  StoreCreateModalComponent,
  StoreEditModalComponent,
  StoreDeleteConfirmationComponent} from './components/index';

import {
  StoreConfigurationModalComponent,
  SettingsSavedEvent} from './components/store-configuration-modal/store-configuration-modal.component';

import { EnvironmentSwitchService } from '../../../../core/services/environment-switch.service';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../core/utils/parse-api-error';

// Import shared components
import {
  ListSearchBarComponent,
  ToastService,
  TableColumn,
  TableAction,
  StatsComponent,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  EmptyStateComponent,
  OptionsDropdownComponent,
  FilterConfig,
  FilterValues,
  DropdownAction,
  IconComponent,
  PaginationComponent,
  ConfirmationModalComponent} from '../../../../shared/components/index';
import { initialPageSize } from '../../../../shared/utils/panel-reading.util';

/** Period the organization cards are loaded with (QUI-1035). */
export interface OrganizationPeriod {
  preset: string;
  date_from?: string;
  date_to?: string;
}

function formatShortDate(isoDate: string): string {
  return new Date(isoDate + 'T12:00:00').toLocaleDateString('es-CO', {
    day: '2-digit',
    month: 'short',
  });
}

/** Human name of a period: the preset label, or the custom date range. */
function describePeriod(period: OrganizationPeriod): string {
  if (period.preset === 'custom' && period.date_from && period.date_to) {
    return period.date_from === period.date_to
      ? formatShortDate(period.date_from)
      : `${formatShortDate(period.date_from)} - ${formatShortDate(period.date_to)}`;
  }
  return getPeriodPresetLabel(period.preset) || 'Hoy';
}

/** Configuración → Notificaciones of the store panel (QUI-1196). */
const STORE_NOTIFICATIONS_PATH = '/admin/settings/general/notificaciones';

@Component({
  selector: 'app-stores',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    StatsComponent,
    IconComponent,
    EmptyStateComponent,
    StoreCreateModalComponent,
    StoreEditModalComponent,
    StoreDeleteConfirmationComponent,
    StoreConfigurationModalComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    OptionsDropdownComponent,
    PaginationComponent,
    ConfirmationModalComponent,
  ],
  template: `
    <div class="space-y-4">
      <!-- Period selector (QUI-1035): same presets and previous-period
           comparison as the store dashboard. Default "Hoy". -->
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <h2 class="text-sm font-semibold text-text-primary">
            Resumen de todas las tiendas
          </h2>
          <p class="text-xs text-text-secondary" data-testid="org-period-label">
            {{ periodLabel() }}
          </p>
        </div>
        <app-options-dropdown
          [adaptive]="true"
          [filters]="periodFilters()"
          [filterValues]="periodFilterValues()"
          title="Período"
          triggerLabel="Período"
          triggerIcon="calendar"
          [debounceMs]="300"
          (filterChange)="onPeriodChange($event)"
          (clearAllFilters)="onClearPeriod()"
        />
      </div>

      @if (periodError()) {
        <div
          class="flex items-start gap-3 p-3 rounded-lg bg-warning-light border border-warning/30"
          role="alert"
        >
          <app-icon
            name="alert-triangle"
            [size]="16"
            class="text-warning shrink-0 mt-0.5"
          ></app-icon>
          <p class="text-xs text-text-secondary leading-relaxed">
            {{ periodError() }} Las cifras siguen mostrando el período
            «{{ periodLabel() }}».
          </p>
        </div>
      }

      <!-- Stats Cards -->
      <div class="stats-container">
        <app-stats
          title="Ingresos"
          [value]="formatCurrency(profitLoss()?.cash?.income || 0)"
          [smallText]="ingresosSubText()"
          iconName="dollar-sign"
          iconBgColor="bg-primary/10"
          iconColor="text-primary"
          [loading]="statsLoading()"
        />
        <app-stats
          title="Ganancias"
          [value]="formatCurrency(profitLoss()?.cash?.net_profit || 0)"
          [smallText]="gananciasSubText()"
          iconName="trending-up"
          iconBgColor="bg-success-light"
          iconColor="text-success"
          [loading]="statsLoading()"
        />
        <app-stats
          title="Balance"
          [value]="formatCurrency(profitLoss()?.cash?.balance || 0)"
          [smallText]="balanceSubText()"
          iconName="wallet"
          iconBgColor="bg-info-light"
          iconColor="text-info"
          [loading]="statsLoading()"
        />
        <app-stats
          title="Gastos"
          [value]="formatCurrency(profitLoss()?.operating_expenses || 0)"
          [smallText]="gastosSubText()"
          iconName="trending-down"
          iconBgColor="bg-error-light"
          iconColor="text-error"
          [loading]="statsLoading()"
        />
      </div>

      @if (hasIncompleteCost()) {
        <div
          class="flex items-start gap-3 p-3 rounded-lg bg-warning-light border border-warning/30"
        >
          <app-icon
            name="alert-triangle"
            [size]="16"
            class="text-warning shrink-0 mt-0.5"
          ></app-icon>
          <p class="text-xs text-text-secondary leading-relaxed">
            {{ incompleteCostText() }}
          </p>
        </div>
      }

      @if (failedStoresText()) {
        <div
          class="flex items-start gap-3 p-3 rounded-lg bg-warning-light border border-warning/30"
          role="status"
        >
          <app-icon
            name="alert-triangle"
            [size]="16"
            class="text-warning shrink-0 mt-0.5"
          ></app-icon>
          <p class="text-xs text-text-secondary leading-relaxed">
            {{ failedStoresText() }}
          </p>
        </div>
      }

      <!-- Stores List -->
      <div class="bg-surface rounded-card shadow-card border border-border overflow-visible">
        <app-list-search-bar
          offset="none"
          label="Tiendas"
          [total]="pagination().total"
          itemsName="tiendas"
          placeholder="Buscar tiendas..."
          [debounceTime]="1000"
          (searchChange)="onSearchChange($event)"
          [filters]="filterConfigs"
          [filterValues]="filterValues()"
          [actions]="dropdownActions"
          [isLoading]="isLoading()"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="clearFilters()"
          (actionClick)="onActionClick($event)"
        />

        <!-- Loading State -->
        @if (isLoading()) {
          <div class="p-8 text-center">
            <div
              class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
            ></div>
            <p class="mt-2 text-text-secondary">Cargando tiendas...</p>
          </div>
        }

        <!-- Empty State -->
        @if (!isLoading() && stores().length === 0) {
          <app-empty-state
            icon="store"
            [title]="getEmptyStateTitle()"
            [description]="getEmptyStateDescription()"
            actionButtonText="Crear Tienda"
            [showRefreshButton]="hasFilters()"
            [showClearFilters]="hasFilters()"
            (actionClick)="openCreateStoreModal()"
            (refreshClick)="refreshStores()"
            (clearFiltersClick)="clearFilters()"
          >
          </app-empty-state>
        }

        <!-- Stores Table -->
        @if (!isLoading() && stores().length > 0) {
          <div class="p-6">
            <app-responsive-data-view
              [data]="stores()"
              [columns]="tableColumns"
              [cardConfig]="cardConfig"
              [actions]="tableActions"
              [loading]="isLoading()"
              emptyMessage="No hay tiendas registradas"
              emptyIcon="store"
              (sort)="onTableSort($event)"
              (rowClick)="viewStore($event)"
            >
            </app-responsive-data-view>
            <div class="mt-4 flex justify-center">
              <app-pagination
                [currentPage]="pagination().page"
                [totalPages]="pagination().totalPages"
                [total]="pagination().total"
                [limit]="pagination().limit"
                infoStyle="none"
                (pageChange)="onPageChange($event)"
              />
            </div>
          </div>
        }
      </div>

      <!-- Create Store Modal -->
      <app-store-create-modal
        [(isOpen)]="isCreateModalOpen"
        [isSubmitting]="isCreatingStore()"
        (submit)="createStore($event)"
        (cancel)="onCreateModalCancel()"
      ></app-store-create-modal>

      <!-- QUI-1451 · Con un NIT de la organización, la tienda nueva necesita su
           propia numeración para facturar. -->
      @if (newEstablishment(); as store) {
        <app-confirmation-modal
          title="¿Agregarla como establecimiento?"
          [message]="newEstablishmentMessage()"
          confirmText="Agregar establecimiento"
          cancelText="Más tarde"
          (confirm)="goToNewEstablishment(store.id)"
          (cancel)="newEstablishment.set(null)"
        ></app-confirmation-modal>
      }

      <!-- Edit Store Modal -->
      <app-store-edit-modal
        [(isOpen)]="isEditModalOpen"
        [isSubmitting]="isUpdatingStore()"
        [store]="selectedStore()"
        (submit)="updateStore($event)"
        (cancel)="onEditModalCancel()"
      ></app-store-edit-modal>

      <!-- Settings Store Modal -->
      <app-store-configuration-modal
        [(isOpen)]="isSettingsModalOpen"
        [storeId]="selectedStoreForSettings()?.id || null"
        [storeName]="selectedStoreForSettings()?.name || ''"
        (settingsSaved)="onSettingsSaved($event)"
        (openStoreNotifications)="openStoreNotifications($event)"
      ></app-store-configuration-modal>

      <!-- Delete Store Confirmation Modal -->
      <app-store-delete-confirmation
        [(isOpen)]="isDeleteModalOpen"
        [store]="selectedStoreForDelete()"
        (confirm)="confirmDeleteStore()"
        (cancel)="onDeleteModalCancel()"
      ></app-store-delete-confirmation>
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
      }
    `,
  ]})
export class StoresComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private currencyService = inject(CurrencyFormatService);
  private storesService = inject(OrganizationStoresService);
  private fb = inject(FormBuilder);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);
  private environmentSwitchService = inject(EnvironmentSwitchService);
  private authFacade = inject(AuthFacade);
  private router = inject(Router);

  /** Tienda recién creada que falta agregar como establecimiento. */
  readonly newEstablishment = signal<{ id: number; name: string } | null>(null);
  readonly newEstablishmentMessage = computed(
    () =>
      `«${this.newEstablishment()?.name ?? ''}» factura con el NIT de tu organización. Asígnale su numeración para que pueda emitir.`,
  );

  readonly stores = signal<StoreListItem[]>([]);
  readonly isLoading = signal(false);
  // Server-side pagination: the API pages at 10 by default (QUI-984).
  readonly pagination = signal({ page: 1, limit: initialPageSize(10), total: 0, totalPages: 0 });
  readonly profitLoss = signal<OrganizationProfitLossSummary | null>(null);
  readonly statsLoading = signal(false);
  readonly ingresosSubText = computed(() =>
    buildIngresosSubText(this.profitLoss(), (v) => this.formatCurrency(v)),
  );
  readonly gananciasSubText = computed(() =>
    buildGananciasSubText(this.profitLoss(), (v) => this.formatCurrency(v)),
  );
  readonly balanceSubText = computed(() =>
    buildBalanceSubText(this.profitLoss(), (v) => this.formatCurrency(v)),
  );
  // ── Period selector (QUI-1035) ────────────────────────────
  // `selectedPreset` is what the dropdown shows; `appliedPeriod` is what the
  // cards were loaded with. They only differ while a "Personalizado" range is
  // incomplete or inverted: that range is never sent, and the cards (and their
  // comparison label) keep describing the last valid period.
  private readonly presetOptions = [...PERIOD_PRESET_OPTIONS];
  readonly selectedPreset = signal<string>('today');
  readonly appliedPeriod = signal<OrganizationPeriod>({ preset: 'today' });
  readonly periodError = signal('');
  readonly periodFilters = computed<FilterConfig[]>(() => {
    const filters: FilterConfig[] = [
      {
        key: 'preset',
        label: 'Período',
        type: 'select',
        options: this.presetOptions,
        placeholder: 'Seleccionar período',
      },
    ];
    if (this.selectedPreset() === 'custom') {
      filters.push({
        key: 'range',
        label: 'Fechas',
        type: 'date-range',
        startKey: 'start_date',
        endKey: 'end_date',
        calendar: true,
        emptyWhenUnset: true,
        requireBothEnds: true,
      });
    }
    return filters;
  });
  // Writable signal set with the EXACT shape the dropdown emitted, so its
  // sync effect's shallowEqual round-trip holds (same reason as QUI-744 in
  // the store dashboard).
  private readonly _periodFilterValues = signal<FilterValues>({ preset: 'today' });
  readonly periodFilterValues = this._periodFilterValues.asReadonly();
  /** Name of the period the cards show (preset label or custom range). */
  readonly periodLabel = computed(() => describePeriod(this.appliedPeriod()));
  /** Guards against a slow earlier response overwriting a newer period. */
  private statsRequestId = 0;

  readonly gastosSubText = computed(() =>
    buildGastosSubText(
      this.profitLoss(),
      (v) => this.formatCurrency(v),
      getPeriodComparisonLabel(this.appliedPeriod().preset),
    ),
  );
  readonly hasIncompleteCost = computed(() =>
    hasIncompleteCostFn(this.profitLoss()),
  );
  readonly incompleteCostText = computed(() =>
    buildIncompleteCostText(this.profitLoss()),
  );
  // QUI-987: una tienda que falla no tumba las tarjetas; se avisa cuál quedó fuera.
  readonly failedStoresText = computed(() => {
    const failed = this.profitLoss()?.failed_stores ?? [];
    if (failed.length === 0) return '';
    const names = failed.map((store) => store.name).join(', ');
    return `No se pudieron incluir en las estadísticas: ${names}. Las cifras corresponden al resto de tiendas.`;
  });
  readonly searchTerm = signal('');
  readonly selectedState = signal('');
  readonly selectedStoreType = signal('');
  readonly filterValues = signal<FilterValues>({});

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'store_type',
      label: 'Tipo',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Tipos' },
        { value: 'physical', label: 'Tienda Física' },
        { value: 'online', label: 'Tienda Online' },
        { value: 'hybrid', label: 'Tienda Híbrida' },
        { value: 'popup', label: 'Tienda Temporal' },
        { value: 'kiosko', label: 'Kiosko' },
      ],
    },
    {
      key: 'state',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos los Estados' },
        { value: 'active', label: 'Activa' },
        { value: 'inactive', label: 'Inactiva' },
      ],
    },
  ];

  readonly dropdownActions: DropdownAction[] = [
    { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    {
      label: 'Nueva Tienda',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
  ];

  // Table configuration
  tableColumns: TableColumn[] = [
    {
      key: 'name',
      label: 'Nombre',
      sortable: true,
      width: '200px',
      priority: 1},
    { key: 'slug', label: 'Slug', sortable: true, width: '150px', priority: 3 },
    {
      key: 'organizations.name',
      label: 'Organización',
      sortable: true,
      width: '180px',
      defaultValue: 'N/A',
      priority: 2},
    {
      key: 'addresses',
      label: 'Dirección',
      sortable: false,
      width: '200px',
      priority: 3,
      transform: (value: any[]) => {
        if (!value || value.length === 0) return 'N/A';
        const primaryAddress = value.find((addr: any) => addr.is_primary);
        if (primaryAddress) {
          return `${primaryAddress.city}, ${primaryAddress.state_province}`;
        }
        return `${value[0].city}, ${value[0].state_province}`;
      }},
    {
      key: 'store_type',
      label: 'Tipo',
      sortable: true,
      width: '120px',
      align: 'center',
      badge: true,
      priority: 2,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorMap: {
          physical: '#22c55e',
          online: '#3b82f6',
          hybrid: '#8b5cf6',
          popup: '#f59e0b',
          kiosko: '#ef4444'}},
      transform: (value: StoreType) => this.formatStoreType(value)},
    {
      key: '_count.store_users',
      label: 'Usuarios',
      sortable: false,
      width: '100px',
      align: 'center',
      defaultValue: '0',
      priority: 3},
    {
      key: 'is_active',
      label: 'Estado',
      sortable: true,
      width: '100px',
      align: 'center',
      badge: true,
      priority: 1,
      badgeConfig: {
        type: 'status',
        size: 'sm'},
      transform: (value: boolean) => this.formatActiveStatus(value)},
  ];

  tableActions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'edit',
      action: (store) => this.editStore(store),
      variant: 'info'},
    {
      label: 'Configuración',
      icon: 'settings',
      action: (store) => this.openSettingsModal(store),
      variant: 'secondary'},
    {
      label: 'Eliminar',
      icon: 'trash-2',
      action: (store) => this.deleteStore(store),
      variant: 'danger'},
  ];

  // Card Config for mobile
  cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'organizations.name',
    subtitleTransform: (item: StoreListItem) => storeCardSubtitle(item, (type) => this.formatStoreType(type)),
    badgeKey: 'is_active',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (val: boolean) => this.formatActiveStatus(val),
    detailKeys: [
      { key: 'slug', label: 'Slug' },
      {
        key: 'store_type',
        label: 'Tipo',
        transform: (val: StoreType) => this.formatStoreType(val)},
      { key: '_count.store_users', label: 'Usuarios', icon: 'users' },
    ]};

  // Modal state
  readonly isCreateModalOpen = model<boolean>(false);
  readonly isCreatingStore = signal(false);
  createStoreForm!: FormGroup;

  // Edit Modal state
  readonly isEditModalOpen = model<boolean>(false);
  readonly isUpdatingStore = signal(false);
  readonly selectedStore = signal<StoreListItem | undefined>(undefined);

  // Settings Modal state
  readonly isSettingsModalOpen = model<boolean>(false);
  readonly selectedStoreForSettings = signal<StoreListItem | undefined>(
    undefined,
  );

  // Delete Confirmation Modal state
  readonly isDeleteModalOpen = model<boolean>(false);
  readonly selectedStoreForDelete = signal<StoreListItem | null>(null);

  readonly hasFilters = computed(
    () =>
      !!(this.searchTerm() || this.selectedState() || this.selectedStoreType()),
  );
constructor() {
    this.initializeCreateForm();
  }

  private initializeCreateForm(): void {
    this.createStoreForm = this.fb.group({
      name: ['', [Validators.required, Validators.minLength(2)]],
      slug: ['', [Validators.required, Validators.minLength(2)]],
      email: ['', [Validators.required, Validators.email]],
      phone: [''],
      website: [''],
      description: [''],
      address: [''],
      city: [''],
      country: [''],
      state: ['active']});
  }

  ngOnInit(): void {
    this.currencyService.loadCurrency();
    this.loadStores();
    this.loadStats();
  }
openCreateStoreModal(): void {
    this.isCreateModalOpen.set(true);
    this.createStoreForm.reset({
      name: '',
      slug: '',
      email: '',
      phone: '',
      website: '',
      description: '',
      address: '',
      city: '',
      country: '',
      state: 'active'});
  }

  /** Solo si las tiendas facturan con el NIT de la organización. */
  private offerEstablishment(store: { id: number; name: string }): void {
    if (
      this.authFacade.fiscalScope() !== 'ORGANIZATION' ||
      !this.authFacade.hasPermission('organization:invoicing:dian:read')
    ) {
      return;
    }
    this.newEstablishment.set({ id: store.id, name: store.name });
  }

  goToNewEstablishment(storeId: number): void {
    this.newEstablishment.set(null);
    void this.router.navigate(['/admin/invoicing/establishments'], {
      queryParams: { establishment_store_id: storeId },
    });
  }

  onCreateModalCancel(): void {
    this.isCreateModalOpen.set(false);
  }

  createStore(storeData?: any | Event): void {
    if (!storeData || storeData instanceof Event) {
      if (this.createStoreForm.invalid) {
        Object.keys(this.createStoreForm.controls).forEach((key) => {
          this.createStoreForm.get(key)?.markAsTouched();
        });
        return;
      }

      const formData = this.createStoreForm.value;
      storeData = {
        name: formData.name,
        slug: formData.slug,
        store_code: formData.name.toLowerCase().replace(/\s+/g, '-'),
        email: formData.email,
        phone: formData.phone || undefined,
        description: formData.description || undefined,
        address: formData.address || undefined,
        city: formData.city || undefined,
        country: formData.country || undefined,
        is_active: formData.state === 'active' ? true : false,
        store_type: StoreType.PHYSICAL};
    }

    this.isCreatingStore.set(true);

    this.storesService
      .createStore(storeData)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response.success && response.data) {
            this.isCreateModalOpen.set(false);
            this.loadStores();
            this.loadStats();
            this.toastService.success('Tienda creada exitosamente');
            this.offerEstablishment(response.data);
          } else {
            this.toastService.error('Respuesta inválida al crear la tienda');
          }
          this.isCreatingStore.set(false);
        },
        error: (error) => {
          console.error('Error creating store:', error);
          this.toastService.error('Error al crear la tienda');
          this.isCreatingStore.set(false);
        }});
  }

  loadStores(): void {
    this.isLoading.set(true);

    const { page, limit } = this.pagination();
    const query = {
      page,
      limit,
      ...(this.searchTerm() && { search: this.searchTerm() }),
      ...(this.selectedState() && {
        is_active:
          this.selectedState() === 'active'
            ? true
            : this.selectedState() === 'inactive'
              ? false
              : undefined}),
      ...(this.selectedStoreType() && {
        store_type: this.selectedStoreType() as StoreType})};

    this.storesService
      .getStores(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (response) => {
        if (response.success && response.data) {
          const total = response.meta?.total ?? response.data.length;
          const totalPages = response.meta?.totalPages ?? 1;
          // The current page can become empty after a delete or a filter
          // change: step back to the last page that still has stores.
          if (response.data.length === 0 && page > 1 && totalPages > 0) {
            this.pagination.update((pg) => ({
              ...pg,
              page: Math.min(page - 1, totalPages),
            }));
            this.loadStores();
            return;
          }
          this.pagination.update((pg) => ({ ...pg, total, totalPages }));
          this.stores.set(
            response.data.map((store: any) => ({
              id: store.id,
              name: store.name,
              slug: store.slug,
              store_code: store.store_code || '',
              store_type: store.store_type || StoreType.PHYSICAL,
              timezone: store.timezone || 'America/Bogota',
              is_active: store.is_active !== undefined ? store.is_active : true,
              manager_user_id: store.manager_user_id,
              organization_id: store.organization_id,
              created_at: store.created_at || new Date().toISOString(),
              updated_at: store.updated_at || new Date().toISOString(),
              onboarding: store.onboarding || false,
              organizations: store.organizations || {
                id: store.organization_id,
                name: 'Unknown',
                slug: 'unknown'},
              addresses: store.addresses || [],
              _count: store._count || {
                products: 0,
                orders: 0,
                store_users: 0}})),
          );
        } else {
          this.stores.set([]);
          this.pagination.update((pg) => ({ ...pg, total: 0, totalPages: 0 }));
        }
        this.isLoading.set(false);
      },
      error: (error) => {
        console.error('Error loading stores:', error);
        this.isLoading.set(false);
      }});
  }

  loadStats(): void {
    const requestId = ++this.statsRequestId;
    const period = this.appliedPeriod();
    const range =
      period.preset === 'custom' && period.date_from && period.date_to
        ? { date_from: period.date_from, date_to: period.date_to }
        : undefined;
    this.statsLoading.set(true);
    this.storesService
      .getOrganizationProfitLoss(period.preset, range)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (requestId !== this.statsRequestId) return;
          this.profitLoss.set(response.data ?? null);
          this.statsLoading.set(false);
        },
        error: (error) => {
          if (requestId !== this.statsRequestId) return;
          console.error('Error loading stats:', error);
          this.statsLoading.set(false);
          this.toastService.error('Error al cargar estadísticas');
        }});
  }

  onPeriodChange(values: FilterValues): void {
    const preset = values['preset'] as string;
    if (!preset) return;

    this.selectedPreset.set(preset);
    const next: FilterValues = { preset };

    if (preset !== 'custom') {
      this._periodFilterValues.set(next);
      this.periodError.set('');
      this.applyPeriod({ preset });
      return;
    }

    const start = (values['start_date'] as string) || '';
    const end = (values['end_date'] as string) || '';
    if (start) next['start_date'] = start;
    if (end) next['end_date'] = end;
    if (values['range_preset']) next['range_preset'] = values['range_preset'];
    this._periodFilterValues.set(next);

    const result = validateCustomRange(start, end);
    if (!result.valid) {
      // Just picked "Personalizado" with no dates yet: nothing to warn about.
      this.periodError.set(start || end ? result.error : '');
      return;
    }
    this.periodError.set('');
    this.applyPeriod({
      preset: 'custom',
      date_from: result.date_from,
      date_to: result.date_to,
    });
  }

  /** "Limpiar" in the period dropdown: back to the default "Hoy". */
  onClearPeriod(): void {
    this.selectedPreset.set('today');
    this._periodFilterValues.set({ preset: 'today' });
    this.periodError.set('');
    this.applyPeriod({ preset: 'today' });
  }

  private applyPeriod(period: OrganizationPeriod): void {
    const current = this.appliedPeriod();
    if (
      current.preset === period.preset &&
      current.date_from === period.date_from &&
      current.date_to === period.date_to
    ) {
      return;
    }
    this.appliedPeriod.set(period);
    this.loadStats();
  }

  // Mismo formateador compacto que el dashboard de tienda
  formatCurrency(value: number): string {
    return this.currencyService.formatCompact(value);
  }

  refreshStores(): void {
    this.loadStores();
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.selectedState.set('');
    this.selectedStoreType.set('');
    this.filterValues.set({});
    this.resetToFirstPage();
    this.loadStores();
  }

  onSearchChange(searchTerm: string): void {
    this.searchTerm.set(searchTerm);
    this.resetToFirstPage();
    this.loadStores();
  }

  onStoreTypeChange(event: any): void {
    this.selectedStoreType.set(event.target.value);
    this.resetToFirstPage();
    this.loadStores();
  }

  onStateChange(event: any): void {
    this.selectedState.set(event.target.value);
    this.resetToFirstPage();
    this.loadStores();
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set({ ...values });
    this.selectedStoreType.set((values['store_type'] as string) || '');
    this.selectedState.set((values['state'] as string) || '');
    this.resetToFirstPage();
    this.loadStores();
  }

  onPageChange(page: number): void {
    this.pagination.update((pg) => ({ ...pg, page }));
    this.loadStores();
  }

  private resetToFirstPage(): void {
    this.pagination.update((pg) => ({ ...pg, page: 1 }));
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'refresh':
        this.refreshStores();
        break;
      case 'create':
        this.openCreateStoreModal();
        break;
    }
  }

  onTableSort(sortEvent: {
    column: string;
    direction: 'asc' | 'desc' | null;
  }): void {
    this.loadStores();
  }

  editStore(store: StoreListItem): void {
    this.selectedStore.set(store);
    this.isEditModalOpen.set(true);
  }

  onEditModalCancel(): void {
    this.isEditModalOpen.set(false);
  }

  updateStore(storeData: StoreEditFormValue): void {
    const store = this.selectedStore();
    if (!store) return;
    // QUI-1003 (P2-2): the id is captured before saving; if another store is
    // opened while the PATCH is in flight, the session slug still patches this one.
    const storeId = store.id;

    this.isUpdatingStore.set(true);

    // QUI-1076: send only what the modal edits; store_type and other fields
    // outside the form must not be overwritten here.
    const updateData = buildStoreUpdatePayload(storeData, store);

    this.storesService
      .updateStore(storeId, updateData)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response.success && response.data) {
            // QUI-1003 — si es la tienda del snapshot de sesión, el sidebar del
            // panel de tienda muestra el slug nuevo sin recargar.
            const savedSlug = (response.data as { slug?: string }).slug;
            if (savedSlug) {
              this.authFacade.updateStoreSlug(savedSlug, storeId);
            }
            this.isEditModalOpen.set(false);
            this.selectedStore.set(undefined);
            this.loadStores();
            this.loadStats();
            this.toastService.success('Tienda actualizada exitosamente');
          } else {
            this.toastService.error(
              'Respuesta inválida al actualizar la tienda',
            );
          }
          this.isUpdatingStore.set(false);
        },
        error: (error) => {
          console.error('Error updating store:', error);
          // QUI-1003 — slug inválido o en uso: el mensaje dice qué corregir.
          const parsed = parseApiError(error);
          this.toastService.error(
            parsed.errorCode === 'STORE_SLUG_TAKEN' ||
              parsed.errorCode === 'STORE_SLUG_INVALID'
              ? parsed.userMessage
              : 'Error al actualizar la tienda',
          );
          this.isUpdatingStore.set(false);
        }});
  }

  // Store actions
  viewStore(store: StoreListItem): void {
    this.switchToStoreEnvironment(store);
  }

  toggleStoreStatus(store: StoreListItem): void {
    const newStatus = store.is_active ? 'inactive' : 'active';
    const action = store.is_active ? 'deactivate' : 'activate';

    if (
      confirm(
        `¿Está seguro de que desea ${action === 'deactivate' ? 'desactivar' : 'activar'} la tienda "${store.name}"?`,
      )
    ) {
      this.storesService
        .updateStore(store.id, { is_active: !store.is_active })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.stores.update((list) =>
              list.map((s) =>
                s.id === store.id ? { ...s, is_active: !s.is_active } : s,
              ),
            );
            this.loadStats();
            this.toastService.success(
              `Tienda ${action === 'deactivate' ? 'desactivada' : 'activada'} exitosamente`,
            );
          },
          error: (error) => {
            console.error('Error toggling store status:', error);
            this.toastService.error(
              `Error al ${action === 'deactivate' ? 'desactivar' : 'activar'} la tienda`,
            );
          }});
    }
  }

  deleteStore(store: StoreListItem): void {
    this.selectedStoreForDelete.set(store);
    this.isDeleteModalOpen.set(true);
  }

  onDeleteModalCancel(): void {
    this.isDeleteModalOpen.set(false);
  }

  confirmDeleteStore(): void {
    if (!this.selectedStoreForDelete()) return;

    this.storesService
      .deleteStore(this.selectedStoreForDelete()!.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response.success) {
            // Reload the page so the total and the next store shift in.
            this.loadStores();
            this.loadStats();
            this.toastService.success('Tienda eliminada exitosamente');
            this.isDeleteModalOpen.set(false);
            this.selectedStoreForDelete.set(null);
          } else {
            this.toastService.error('Respuesta inválida al eliminar la tienda');
          }
        },
        error: (error) => {
          console.error('Error deleting store:', error);
          this.toastService.error('Error al eliminar la tienda');
        }});
  }

  openSettingsModal(store: StoreListItem): void {
    this.selectedStoreForSettings.set(store);
    this.isSettingsModalOpen.set(true);
  }

  /**
   * The per-flow notices live in the store panel: switch there on request and
   * open Notificaciones. The modal closes only once the switch succeeded,
   * so cancelling or a failed switch leaves the person where they were.
   */
  openStoreNotifications(onConfirmed?: () => void): void {
    const store = this.selectedStoreForSettings();
    if (!store) return;
    void this.switchToStoreEnvironment(store, STORE_NOTIFICATIONS_PATH, () => {
      onConfirmed?.();
      this.isSettingsModalOpen.set(false);
    });
  }

  onSettingsSaved(event?: SettingsSavedEvent): void {
    // Settings were saved successfully in the modal
    // Update only the current store in the list instead of reloading all stores
    if (this.selectedStoreForSettings() && event?.storeName) {
      const id = this.selectedStoreForSettings()!.id;
      const name = event.storeName;
      this.stores.update((list) =>
        list.map((s) => (s.id === id ? { ...s, name } : s)),
      );
      this.selectedStoreForSettings()!.name = name;
    }
    // Don't reload all stores - the modal handles reloading its own settings
  }

  // Helper methods for table display
  formatStoreType(type: StoreType): string {
    const typeMap: { [key in StoreType]: string } = {
      [StoreType.PHYSICAL]: 'Física',
      [StoreType.ONLINE]: 'Online',
      [StoreType.HYBRID]: 'Híbrida',
      [StoreType.POPUP]: 'Temporal',
      [StoreType.KIOSKO]: 'Kiosco'};
    return typeMap[type] || type;
  }

  formatActiveStatus(isActive: boolean): string {
    return isActive ? 'Activa' : 'Inactiva';
  }

  getEmptyStateTitle(): string {
    if (this.hasFilters()) {
      return 'Ninguna tienda coincide con tus filtros';
    }
    return 'No hay tiendas';
  }

  getEmptyStateDescription(): string {
    if (this.hasFilters()) {
      return 'Prueba ajustando la búsqueda o los filtros';
    }
    return 'Crea tu primera tienda para empezar.';
  }

  private async switchToStoreEnvironment(
    store: StoreListItem,
    redirectPath?: string,
    onConfirmed?: () => void,
  ): Promise<void> {
    try {
      const confirmed = await this.dialogService.confirm(
        {
          title: 'Cambiar al entorno de la tienda',
          message: `¿Deseas cambiar al entorno de administración de la tienda <strong class="text-lg font-semibold text-[var(--color-primary)]">${store.name}</strong>?<br><br>Serás redirigido al panel de administración de STORE_ADMIN para esta tienda específica.`,
          confirmText: 'Cambiar de entorno',
          cancelText: 'Cancelar',
          confirmVariant: 'primary'},
        {
          size: 'md',
          customClasses: 'store-switch-modal'},
      );

      if (confirmed) {
        const success =
          await this.environmentSwitchService.performEnvironmentSwitch(
            'STORE_ADMIN',
            store.slug,
            redirectPath,
          );

        if (success) {
          // Closing the modal only after a switch that worked keeps it open
          // (with its state) when the switch fails.
          onConfirmed?.();
          this.toastService.success(
            `Cambiado al entorno de la tienda "${store.name}"`,
          );
        } else {
          this.toastService.error('No se pudo cambiar al entorno de la tienda');
        }
      }
    } catch (error) {
      console.error('Error switching to store environment:', error);
      this.toastService.error('Error al cambiar al entorno de la tienda');
    }
  }
}
