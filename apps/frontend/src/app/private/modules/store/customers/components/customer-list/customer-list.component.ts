import {
  Component,
  DestroyRef,
  OnInit,
  TemplateRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { buildCrmFilterConfigs, mergeFilterValues, toCrmFilterId } from './crm-filters.util';
import { firstValueFrom } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { CardComponent } from '../../../../../../shared/components/card/card.component';
import {
  ResponsiveDataViewComponent,
  ListSearchBarComponent,
  IconComponent,
  ButtonComponent,
  TableColumn,
  TableAction,
  ItemListCardConfig,
  DropdownAction,
  PaginationComponent,
  FilterConfig,
  FilterValues,
  SelectorComponent,
  SelectorOption,
  ToastService,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../../crm/shared/crm-segments.service';
import {
  DianDepartmentOption,
  DianMunicipalityLookupService,
  DianMunicipalityOption,
} from '../../../../../../shared/services/dian-municipality-lookup.service';
import { Customer } from '../../models/customer.model';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { getDocumentTypeLabel } from '../../../../../../shared/constants/document-types';
import { customerDisplayName } from '../../../../../../shared/utils/customer-display-name.util';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { IMPORT_MENU_ACTION, injectImportEntry } from '../../../../../../shared/services/import-entry';
import { ImportRunChipComponent } from '../../../settings/imports/components/import-result-links/import-run-chip.component';
import { ImportModuleNoticeComponent } from '../../../settings/imports/components/import-module-notice/import-module-notice.component';
import { CrmService } from '../../crm/shared/crm.service';
import { CustomerCrmMemberships } from '../../crm/shared/crm.interface';
import { CrmMembershipChipsComponent } from '../../crm/shared/crm-membership-chips.component';
import { whatsappUsernameLabel } from '../../../../../../shared/utils/whatsapp-username.util';

export interface CustomerLocationFilter {
  state_province?: string;
  city?: string;
}

export interface CustomerCrmFilter {
  tag_id?: number;
  segment_id?: number;
}

/** Customers added to or removed from a segment in one request (API limit). */
const SEGMENT_BULK_MAX = 500;

@Component({
  selector: 'app-customer-list',
  standalone: true,
  imports: [
    CardComponent,
    ResponsiveDataViewComponent,
    ListSearchBarComponent,
    IconComponent,
    ButtonComponent,
    FormsModule,
    PaginationComponent,
    CrmMembershipChipsComponent,
    SelectorComponent,
    ImportModuleNoticeComponent,
    ImportRunChipComponent,
  ],
  template: `
    <ng-template #membershipCell let-row>
      <app-crm-membership-chips
        [segments]="membershipOf(row.id)?.segments ?? []"
        [tags]="membershipOf(row.id)?.tags ?? []"
      ></app-crm-membership-chips>
    </ng-template>

    <!-- Contenedor de lista de clientes - Mobile First -->
    <app-card [responsive]="true" [padding]="false" overflow="visible">
      <!-- Search Section: shared mobile search bar (sticky below stats on mobile) -->
      <app-list-search-bar
        label="Clientes"
        placeholder="Buscar clientes..."
        [filters]="filterConfigs()"
        [filterValues]="filterValues()"
        [searchValue]="initialSearch()"
        [actions]="dropdownActions()"
        [isLoading]="loading()"
        (searchChange)="onSearch($event)"
        (filterChange)="onFilterChange($event)"
        (clearAllFilters)="clearFilters()"
        (actionClick)="onActionClick($event)"
      ></app-list-search-bar>

      @if (importRun(); as run) {
        <app-import-run-chip class="px-2 pt-2 md:px-4" [publicId]="run" (removed)="importRunRemoved.emit()" />
      }

      <app-import-module-notice
        target="customers"
        templateType="customers"
        [canImport]="importEntry.visible()"
        (launch)="importEntry.open()"
      />

      <!-- Estado de carga -->
      @if (loading()) {
        <div class="p-6 text-center">
          <div class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
          <p class="mt-2 text-sm text-text-secondary">Cargando clientes...</p>
        </div>
      }

      <!-- Estado vacío -->
      @if (!loading() && customers().length === 0) {
        <div class="p-12 text-center text-gray-500">
          <app-icon name="users" [size]="48" class="mx-auto mb-4 text-gray-300"></app-icon>
          <h3 class="text-lg font-medium text-gray-900">No se encontraron clientes</h3>
          <p class="mt-1 text-sm">
            {{ importRun() ? 'Quita el filtro de la importación para ver los demás.' : 'Comienza creando un nuevo cliente.' }}
          </p>
          <div class="mt-6 flex justify-center">
            <app-button variant="primary" (clicked)="create.emit()">
              <app-icon slot="icon" name="plus" [size]="16"></app-icon>
              Agregar Cliente
            </app-button>
          </div>
        </div>
      }

      <!-- Agregar o quitar clientes de un segmento, en lote -->
      @if (selecting()) {
        <div
          class="mx-2 mt-2 flex flex-col gap-3 rounded-2xl border border-primary/25 bg-primary/5 p-3 md:mx-4 md:flex-row md:items-end"
          role="region"
          aria-label="Agregar clientes a un segmento"
        >
          <div class="min-w-0 md:w-72">
            <app-selector
              label="Segmento"
              placeholder="Elige un segmento"
              [searchable]="true"
              [options]="segmentOptions()"
              [ngModel]="targetSegmentId()"
              (ngModelChange)="targetSegmentId.set($event)"
            ></app-selector>
          </div>
          <p class="text-sm text-text-secondary md:flex-1" aria-live="polite">
            <strong class="text-text-primary">{{ selectedIds().size }}</strong>
            {{ selectedIds().size === 1 ? 'cliente seleccionado' : 'clientes seleccionados' }}
            (puedes elegir en varias páginas)
            @if (selectedIds().size > 500) {
              <span class="block text-error">Máximo 500 clientes por vez.</span>
            }
          </p>
          <div class="flex flex-wrap gap-2">
            <app-button
              variant="primary"
              size="sm"
              [disabled]="!canApplySegment()"
              [loading]="applyingSegment() === 'add'"
              (clicked)="applySegment('add')"
            >
              <app-icon slot="icon" name="user-plus" [size]="14"></app-icon>
              Agregar
            </app-button>
            <app-button
              variant="outline"
              size="sm"
              [disabled]="!canApplySegment()"
              [loading]="applyingSegment() === 'remove'"
              (clicked)="applySegment('remove')"
            >
              <app-icon slot="icon" name="user-minus" [size]="14"></app-icon>
              Quitar
            </app-button>
            <app-button variant="ghost" size="sm" (clicked)="stopSelecting()">Cancelar</app-button>
          </div>
        </div>
      }

      <!-- Data Table + Pagination -->
      @if (!loading() && customers().length > 0) {
        <div class="px-2 pb-2 pt-1 md:p-4">
          <app-responsive-data-view
            [data]="rows()"
            [columns]="columns()"
            [cardConfig]="cardConfig"
            [actions]="actions"
            [loading]="loading()"
            [hoverable]="true"
            [striped]="true"
            [emptyMessage]="'No hay clientes para mostrar'"
            [emptyIcon]="'users'"
            tableSize="md"
            [selectable]="selecting()"
            [selectedIds]="selectedIds()"
            (selectedIdsChange)="selectedIds.set($event)"
          ></app-responsive-data-view>

          @if (totalItems() > 0) {
            <div class="mt-4 border-t border-border pt-4">
              <app-pagination
                [currentPage]="page()"
                [total]="totalItems()"
                [limit]="limit()"
                [totalPages]="totalPages"
                infoStyle="none"
                (pageChange)="onPageChangeAction($event)"
              ></app-pagination>
            </div>
          }
        </div>
      }
    </app-card>
  `,
})
export class CustomerListComponent implements OnInit {
  private currencyService = inject(CurrencyFormatService);
  private readonly crm = inject(CrmService);
  private readonly auth = inject(AuthFacade);
  /** «Importar» (importador); la carga de siempre sigue como «Carga con plantilla» (D4, D11). */
  protected readonly importEntry = injectImportEntry('customers');
  private readonly canReadCustomers = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:customers:read'),
  );

  readonly customers = input<Customer[]>([]);
  readonly loadingInput = input(false, { alias: 'loading' });
  private readonly internalLoading = signal(false);
  readonly loading = computed(() => this.loadingInput() || this.internalLoading());
  readonly totalItems = input(0);
  readonly page = input(1);
  readonly limit = input(10);

  readonly search = output<string>();
  readonly create = output<void>();
  readonly edit = output<Customer>();
  readonly delete = output<Customer>();
  readonly viewDetail = output<Customer>();
  readonly bulkUpload = output<void>();
  readonly aiImport = output<void>();
  /**
   * Entrada a la vista dedicada de edición masiva. Es la ÚNICA puerta (no hay
   * ítem de sidebar) y se gatea con `store:customers:update`, el mismo permiso
   * que exige el backend para escribir el lote.
   */
  readonly bulkEdit = output<void>();
  readonly pageChange = output<number>();
  /** Department/city filter, as the names stored on `addresses`. */
  readonly locationFilter = output<CustomerLocationFilter>();
  /** Segment/tag filter. Solo se emite lo que el usuario elige. */
  readonly crmFilter = output<CustomerCrmFilter>();

  /** QUI-1331 — filtros con los que se vuelve del detalle. Solo cuentan al abrir. */
  readonly initialSearch = input('');
  readonly initialLocation = input<CustomerLocationFilter>({});
  readonly initialCrm = input<CustomerCrmFilter>({});

  /** «Ver lo importado»: importación que filtra la lista; el padre la aplica. */
  readonly importRun = input('');
  readonly importRunRemoved = output<void>();

  /**
   * Valores vivos de la tienda. Si una lista viene vacia, su filtro no se
   * pinta: nunca hay selectores sin opciones.
   */
  readonly segments = input<Array<{ id: number; name: string }>>([]);
  readonly tags = input<Array<{ id: number; name: string }>>([]);

  // ── Agregar a segmento (en lote) ────────────────────────────────────────
  private readonly segmentsApi = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);
  private readonly canManageSegments = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_segments:manage'),
  );
  /** The list shows checkboxes to add or remove customers of a segment. */
  readonly selecting = signal(false);
  readonly selectedIds = signal<Set<string | number>>(new Set());
  readonly targetSegmentId = signal<number | null>(null);
  readonly applyingSegment = signal<'add' | 'remove' | null>(null);
  /**
   * Every segment of the store, loaded when selection starts: the filter
   * options hide empty segments, and a new manual segment starts empty.
   */
  readonly targetSegments = signal<Array<{ id: number; name: string; is_dynamic: boolean }>>([]);
  readonly segmentOptions = computed<SelectorOption[]>(() =>
    this.targetSegments().map((segment) => ({ value: segment.id, label: segment.name })),
  );
  readonly canApplySegment = computed(
    () =>
      !!this.targetSegmentId() &&
      this.selectedIds().size > 0 &&
      this.selectedIds().size <= SEGMENT_BULK_MAX &&
      !this.applyingSegment(),
  );

  // ── Department / city filter (DANE catalog) ─────────────────────────────
  private readonly destroyRef = inject(DestroyRef);
  private readonly dane = inject(DianMunicipalityLookupService);
  private readonly departments = signal<DianDepartmentOption[]>([]);
  private readonly municipalities = signal<DianMunicipalityOption[]>([]);
  readonly filterValues = signal<FilterValues>({ department: null, city: null });

  readonly filterConfigs = computed<FilterConfig[]>(() => {
    const hasDepartment = !!this.filterValues()['department'];
    return [
      {
        key: 'department',
        label: 'Departamento',
        type: 'select',
        placeholder: 'Todos los departamentos',
        options: this.departments().map((d) => ({ value: d.code, label: d.name })),
      },
      {
        key: 'city',
        label: 'Ciudad',
        type: 'select',
        placeholder: hasDepartment ? 'Todas las ciudades' : 'Elige un departamento',
        disabled: !hasDepartment,
        options: this.municipalities().map((m) => ({ value: m.code, label: m.name })),
      },
      // Filtros dinamicos: solo aparecen si la tienda tiene valores.
      ...buildCrmFilterConfigs(this.segments(), this.tags()),
    ];
  });


  get totalPages(): number {
    return Math.ceil(this.totalItems() / this.limit());
  }

  /** Segments and tags of the customers on screen, by customer id. */
  private readonly memberships = signal<Map<number, CustomerCrmMemberships>>(new Map());
  private membershipsRequest = 0;

  private opened = false;
  private catalogReady = false;
  /** Ya se restauró la ubicación, o la persona la cambió antes de que cargara. */
  private locationTouched = false;

  constructor() {
    // Asegurar que la moneda esté cargada
    this.currencyService.loadCurrency();

    // Best effort: without the catalog the filter shows no options.
    this.dane
      .listDepartments()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (departments) => {
          this.departments.set(departments);
          this.catalogReady = true;
          this.restoreLocation();
        },
        error: () => {
          this.departments.set([]);
          this.catalogReady = true;
          this.restoreLocation();
        },
      });

    effect(() => {
      const ids = this.customers()
        .map((customer) => customer.id)
        .filter((id): id is number => typeof id === 'number');
      untracked(() => void this.loadMemberships(ids));
    });
  }

  protected membershipOf(customerId: number): CustomerCrmMemberships | undefined {
    return this.memberships().get(customerId);
  }

  /** Text version for the mobile card: two names and "+N". */
  private membershipText(customerId: number | undefined): string {
    const row = customerId ? this.memberships().get(customerId) : undefined;
    const names = [
      ...(row?.segments ?? []).map((segment) => segment.name),
      ...(row?.tags ?? []).map((tag) => tag.name),
    ];
    if (!names.length) return '—';
    const rest = names.length - 2;
    return names.slice(0, 2).join(', ') + (rest > 0 ? ` +${rest}` : '');
  }

  /** Best effort: without CRM access the column shows a dash. */
  private async loadMemberships(ids: number[]): Promise<void> {
    const request = ++this.membershipsRequest;
    if (!ids.length || !this.canReadCustomers()) {
      this.memberships.set(new Map());
      return;
    }
    try {
      const rows = await firstValueFrom(this.crm.memberships(ids));
      if (request !== this.membershipsRequest) return;
      this.memberships.set(new Map(rows.map((row) => [row.customer_id, row])));
    } catch {
      if (request === this.membershipsRequest) this.memberships.set(new Map());
    }
  }

  // Dropdown actions
  //
  // «Edición masiva» se oculta sin `store:customers:update`: es afordancia de
  // UI, el permiso real lo impone el backend. En este repo la lista comparte
  // `app-list-search-bar`, así que no hay `disabled` por acción: se filtra el
  // catálogo antes de pasarlo.
  readonly dropdownActions = computed<DropdownAction[]>(() => {
    const canBulkEdit = this.auth.isOwner() || this.auth.hasPermission('store:customers:update');
    const actions: DropdownAction[] = [
      IMPORT_MENU_ACTION,
      { label: 'Carga con plantilla', icon: 'file-spreadsheet', action: 'bulk-upload' },
      { label: 'Cargar con IA', icon: 'sparkles', action: 'ai-import' },
      { label: 'Edición masiva', icon: 'list-checks', action: 'bulk-edit' },
      { label: 'Agregar a segmento', icon: 'user-plus', action: 'segment-members' },
      {
        label: 'Nuevo Cliente',
        icon: 'plus',
        action: 'create',
        variant: 'primary',
      },
    ];
    const canSegment = this.canManageSegments();
    const canImport = this.importEntry.visible();
    return actions.filter((action) => {
      if (action.action === IMPORT_MENU_ACTION.action) return canImport;
      if (action.action === 'bulk-edit') return canBulkEdit;
      if (action.action === 'segment-members') return canSegment;
      return true;
    });
  });

  private readonly membershipCell = viewChild<TemplateRef<unknown>>('membershipCell');

  /**
   * QUI-1263: the shared table and cards print their own dash without running
   * `transform` when the value is empty, so the contact is already resolved here.
   */
  protected readonly rows = computed(() =>
    this.customers().map((customer) => ({
      ...customer,
      contact: customer.phone || whatsappUsernameLabel(customer.whatsapp_username) || '—',
    })),
  );

  // Nothing here sorts: the list does not pass [sortable] and the API has no
  // sort, so no column is marked sortable.
  readonly columns = computed<TableColumn[]>(() => [
    {
      // `id` y no `first_name`: la tabla compartida no aplica `transform`
      // cuando el valor de la columna está vacío, y una persona jurídica
      // tiene `first_name = ''` → se veía «—» en vez de su razón social.
      key: 'id',
      label: 'Cliente',
      priority: 1,
      transform: (_val: any, row?: any) => customerDisplayName(row, '-'),
    },
    {
      key: 'document_number',
      label: 'Documento',
      priority: 2,
      transform: (_val: any, row?: any) => {
        const docNumber = row?.document_number;
        const docType = row?.document_type;
        if (!docNumber) return 'Sin documento';
        return docType ? `${getDocumentTypeLabel(docType)} ${docNumber}` : docNumber;
      },
    },
    {
      key: 'email',
      label: 'Correo',
      priority: 2,
      transform: (val: any) => val || 'Sin correo',
    },
    {
      key: 'contact',
      label: 'Teléfono',
      priority: 3,
    },
    {
      key: 'crm_memberships',
      label: 'Segmentos y etiquetas',
      priority: 2,
      template: this.membershipCell(),
      transform: (_val: any, row?: any) => this.membershipText(row?.id),
    },
  ]);

  cardConfig: ItemListCardConfig = {
    titleKey: 'first_name',
    titleTransform: (item: any) => customerDisplayName(item, '-'),
    subtitleKey: 'email',
    subtitleTransform: (item: any) => item?.email || 'Sin correo',
    avatarFallbackIcon: 'user',
    avatarShape: 'circle',
    detailKeys: [
      {
        key: 'contact',
        label: 'Teléfono',
        icon: 'phone',
      },
      {
        key: 'document_number',
        label: 'Documento',
        icon: 'credit-card',
        transform: (_v: any, item?: any) => {
          const docNumber = item?.document_number;
          const docType = item?.document_type;
          if (!docNumber) return 'Sin documento';
          return docType ? `${getDocumentTypeLabel(docType)} ${docNumber}` : docNumber;
        },
      },
      {
        // `id` always exists, so the card runs the transform instead of printing "-".
        key: 'id',
        label: 'Segmentos y etiquetas',
        icon: 'users',
        transform: (_v: any, item?: any) => this.membershipText(item?.id),
      },
    ],
    footerKey: 'total_spend',
    footerLabel: 'Total Gastado',
    footerStyle: 'prominent',
    footerTransform: (v: any) => this.formatCurrency(v || 0),
  };

  actions: TableAction[] = [
    {
      label: 'Ver',
      tooltip: 'Ver detalle',
      icon: 'eye',
      variant: 'secondary',
      opensDetail: true,
      action: (row: any) => this.viewDetail.emit(row),
    },
    {
      label: 'Editar',
      tooltip: 'Editar',
      icon: 'edit',
      variant: 'info',
      action: (row: any) => this.edit.emit(row),
    },
    {
      label: 'Eliminar',
      tooltip: 'Eliminar',
      icon: 'trash-2',
      variant: 'danger',
      action: (row: any) => this.delete.emit(row),
    },
  ];

  ngOnInit(): void {
    this.opened = true;
    const crm = this.initialCrm();
    if (crm.segment_id || crm.tag_id) this.setCrmValues(crm);
    this.restoreLocation();
  }

  setCrmValues({ segment_id, tag_id }: CustomerCrmFilter): void {
    this.filterValues.update((values) => ({
      ...values,
      segment: segment_id ? String(segment_id) : null,
      tag: tag_id ? String(tag_id) : null,
    }));
  }

  /**
   * El padre ya filtró por los nombres guardados; aquí solo se marcan los
   * selectores cuando llega el catálogo. Lo que no se pueda marcar se quita,
   * para no dejar un filtro aplicado que no se ve.
   */
  private restoreLocation(): void {
    if (!this.opened || !this.catalogReady || this.locationTouched) return;
    this.locationTouched = true;
    const { state_province, city } = this.initialLocation();
    if (!state_province && !city) return;
    const code = this.departments().find((d) => d.name === state_province)?.code;
    if (!code) {
      this.emitLocationFilter();
      return;
    }
    this.filterValues.update((values) => ({ ...values, department: code }));
    this.loadMunicipalities(code, city);
  }

  onSearch(query: string) {
    this.search.emit(query);
  }

  onFilterChange(values: FilterValues): void {
    const previous = this.filterValues();
    const { department, city, merged } = mergeFilterValues(values, previous);

    // Se guarda el objeto COMPLETO: el panel compara el numero de claves y
    // pisaria el valor elegido si aqui se perdieran `segment`/`tag`.
    this.filterValues.set(merged);
    if (department !== previous['department']) this.loadMunicipalities(department);

    const locationChanged =
      department !== previous['department'] || city !== (previous['city'] ?? null);
    if (locationChanged) {
      this.locationTouched = true;
      this.emitLocationFilter();
    }

    const segmentId = toCrmFilterId(values['segment']);
    const tagId = toCrmFilterId(values['tag']);
    const crmChanged =
      segmentId !== toCrmFilterId(previous['segment']) ||
      tagId !== toCrmFilterId(previous['tag']);
    if (crmChanged) this.crmFilter.emit({ segment_id: segmentId, tag_id: tagId });
  }

  clearFilters(): void {
    this.locationTouched = true;
    this.filterValues.set({});
    this.municipalities.set([]);
    // Primero la importación: cada aviso recarga, y ninguno debe llevarla ya.
    if (this.importRun()) this.importRunRemoved.emit();
    this.emitLocationFilter();
    this.crmFilter.emit({});
  }

  private loadMunicipalities(departmentCode: string | null, restoreCity?: string): void {
    this.municipalities.set([]);
    if (!departmentCode) return;
    this.dane
      .listByDepartment(departmentCode)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          // Ignore a late answer for a department that is no longer selected.
          if (this.filterValues()['department'] === departmentCode) {
            this.municipalities.set(rows);
            this.restoreCity(restoreCity);
          }
        },
        error: () => {
          this.municipalities.set([]);
          this.restoreCity(restoreCity);
        },
      });
  }

  private restoreCity(name?: string): void {
    if (!name) return;
    const code = this.municipalities().find((m) => m.name === name)?.code;
    if (code) this.filterValues.update((values) => ({ ...values, city: code }));
    else this.emitLocationFilter();
  }

  /** Sends names, not DANE codes: `addresses` stores the names. */
  private emitLocationFilter(): void {
    const { department, city } = this.filterValues();
    this.locationFilter.emit({
      state_province: this.departments().find((d) => d.code === department)?.name,
      city: this.municipalities().find((m) => m.code === city)?.name,
    });
  }

  onPageChangeAction(page: number) {
    this.pageChange.emit(page);
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        this.create.emit();
        break;
      case IMPORT_MENU_ACTION.action:
        this.importEntry.open();
        break;
      case 'bulk-upload':
        this.bulkUpload.emit();
        break;
      case 'ai-import':
        this.aiImport.emit();
        break;
      case 'bulk-edit':
        this.bulkEdit.emit();
        break;
      case 'segment-members':
        void this.startSelecting();
        break;
    }
  }

  private async startSelecting(): Promise<void> {
    try {
      const segments = await firstValueFrom(this.segmentsApi.segments());
      this.targetSegments.set(
        segments.map(({ id, name, is_dynamic }) => ({ id, name, is_dynamic })),
      );
      if (!segments.length) {
        this.toast.info('Primero crea un segmento en Clientes → Segmentos');
        return;
      }
      this.selecting.set(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  stopSelecting(): void {
    this.selecting.set(false);
    this.selectedIds.set(new Set());
  }

  /** Adds or removes (manual membership only) the selected customers. */
  async applySegment(mode: 'add' | 'remove'): Promise<void> {
    const segmentId = this.targetSegmentId();
    const ids = [...this.selectedIds()].map(Number).filter((id) => Number.isInteger(id) && id > 0);
    if (!segmentId || !ids.length || this.applyingSegment()) return;
    const segment = this.targetSegments().find((item) => item.id === segmentId);
    const name = segment?.name ?? '';
    this.applyingSegment.set(mode);
    try {
      if (mode === 'add') {
        const result = await firstValueFrom(this.segmentsApi.addSegmentMembers(segmentId, ids));
        const already = result.already ? ` (${result.already} ya estaban)` : '';
        this.toast.success(
          `Se agregaron ${result.added} ${result.added === 1 ? 'cliente' : 'clientes'} a «${name}»${already}`,
        );
      } else {
        const result = await firstValueFrom(this.segmentsApi.removeSegmentMembers(segmentId, ids));
        this.toast.success(
          `Se quitaron ${result.removed} ${result.removed === 1 ? 'cliente' : 'clientes'} de «${name}»` +
            (segment?.is_dynamic ? ' (los que cumplen sus reglas siguen en el segmento)' : ''),
        );
      }
      this.stopSelecting();
      const pageIds = this.customers()
        .map((customer) => customer.id)
        .filter((id): id is number => typeof id === 'number');
      void this.loadMemberships(pageIds);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.applyingSegment.set(null);
    }
  }

  formatCurrency(value: number): string {
    return this.currencyService.format(value);
  }

}
