import { Component, inject, signal, computed, DestroyRef, viewChild } from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subscription, catchError, finalize, map, of, switchMap } from 'rxjs';
import { CustomerListComponent, CustomerCrmFilter, CustomerLocationFilter, CustomerModalComponent, CustomerBulkUploadModalComponent, CustomerAiImportModalComponent } from './components';
import {
  CUSTOMER_MODAL_FILLABLE_FIELDS,
  type PendingCustomerAddressEdit,
} from './components/customer-modal/customer-modal.component';
import { DuplicateCustomerDialogComponent } from './components/customer-modal/duplicate-customer-dialog.component';
import { translateCustomerError, extractDocumentConflict } from './utils/customer-error.translator';
import { StatsComponent } from '../../../../shared/components/stats/stats.component';
import { CustomersService, addressToLocationPayload } from './services/customers.service';
import {
  Customer,
  CustomerStats,
  CreateCustomerRequest,
  ExistingCustomerSummary,
  UpdateCustomerRequest,
  CustomerFilterOptions,
} from './models/customer.model';
import { ToastService, DialogService, type AddressPayload } from '../../../../shared/components';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import {
  VexiUiHost,
  VexiUiHostRegistry,
  vexiWhenReady,
} from '../../../../core/services/vexi-ui-host.registry';
import { customerDisplayName } from '../../../../shared/utils/customer-display-name.util';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlId,
  urlText,
} from '../../../../shared/services/list-url-state.service';
import { IMPORT_RUN_PARAM, isImportRunId } from '../settings/imports/components/import-result-links/import-run-query';
import { initialPageSize } from '../../../../shared/utils/panel-reading.util';

/** QUI-1331 — filtros que se conservan al abrir un cliente y volver. */
const LIST_URL: ListUrlConfig = {
  path: '/admin/customers/all',
  rules: {
    state_province: urlText(),
    city: urlText(),
    segment_id: urlId(),
    tag_id: urlId(),
    [IMPORT_RUN_PARAM]: { accepts: isImportRunId },
  },
};

@Component({
  selector: 'app-customers',
  standalone: true,
  imports: [
    StatsComponent,
    CustomerListComponent,
    CustomerModalComponent,
    CustomerBulkUploadModalComponent,
    CustomerAiImportModalComponent,
    DuplicateCustomerDialogComponent,
  ],
  template: `
    <div class="w-full">
      <!-- Stats Grid -->
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Total clientes"
          [value]="stats()?.total_customers || 0"
          smallText="+12% vs el mes pasado"
          iconName="users"
          iconBgColor="bg-primary/10"
          iconColor="text-primary"
        ></app-stats>

        <app-stats
          title="Clientes activos"
          [value]="stats()?.active_customers || 0"
          smallText="+5% vs el mes pasado"
          iconName="user-check"
          iconBgColor="bg-green-100"
          iconColor="text-green-600"
        ></app-stats>

        <app-stats
          title="Nuevos este mes"
          [value]="stats()?.new_customers_this_month || 0"
          smallText="+8% vs el mes pasado"
          iconName="user-plus"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
        ></app-stats>

        <app-stats
          title="Ingresos totales"
          [value]="formatRevenue(stats()?.total_revenue || 0)"
          smallText="+15% vs el mes pasado"
          iconName="dollar-sign"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-600"
        ></app-stats>
      </div>

      <!-- List -->
      <app-customer-list
        [customers]="customers()"
        [loading]="loading()"
        [totalItems]="totalItems()"
        [page]="page()"
        [limit]="limit()"
        (search)="onSearch($event)"
        (locationFilter)="onLocationFilter($event)"
        (crmFilter)="onCrmFilter($event)"
        [initialSearch]="initialSearch"
        [initialLocation]="initialLocation"
        [initialCrm]="crmFilter()"
        [segments]="filterOptions().segments"
        [tags]="filterOptions().tags"
        [importRun]="importRun()"
        (importRunRemoved)="onImportRunRemoved()"
        (pageChange)="onPageChange($event)"
        (create)="openCreateModal()"
        (edit)="openEditModal($event)"
        (delete)="onDelete($event)"
        (viewDetail)="onViewDetail($event)"
        (bulkUpload)="openBulkUploadModal()"
        (aiImport)="isAiImportModalOpen.set(true)"
        (bulkEdit)="openBulkEdit()"
      ></app-customer-list>

      <!-- Modal -->
      <app-customer-modal
        [isOpen]="isModalOpen()"
        [customer]="selectedCustomer()"
        [loading]="actionLoading()"
        [nameOnlyRequired]="true"
        [showPriceTier]="true"
        [deferAddressSave]="true"
        (closed)="closeModal()"
        (save)="onSave($event)"
        (addressData)="onAddressData($event)"
        (addressEdit)="onAddressEdit($event)"
      ></app-customer-modal>

      <!-- Documento ya registrado: editar / agregar ubicación / cancelar -->
      <app-duplicate-customer-dialog
        [isOpen]="duplicateExisting() !== null"
        [existing]="duplicateExisting()"
        [hasAddress]="hasPendingAddress()"
        [loading]="addingLocation()"
        (editExisting)="onDuplicateEdit()"
        (addToStore)="onDuplicateAddToStore()"
        (addLocation)="onDuplicateAddLocation($event)"
        (cancelled)="onDuplicateCancel()"
      ></app-duplicate-customer-dialog>

      <!-- Bulk Upload Modal -->
      <app-customer-bulk-upload-modal
        [isOpen]="isBulkUploadModalOpen()"
        (isOpenChange)="isBulkUploadModalOpen.set($event)"
        (uploadComplete)="onBulkUploadComplete()"
      ></app-customer-bulk-upload-modal>

      <!-- Carga de clientes con IA -->
      <app-customer-ai-import-modal
        [isOpen]="isAiImportModalOpen()"
        (close)="isAiImportModalOpen.set(false)"
        (imported)="onBulkUploadComplete()"
      ></app-customer-ai-import-modal>
    </div>
  `,
})
export class CustomersComponent {
  private destroyRef = inject(DestroyRef);
  private currencyService = inject(CurrencyFormatService);
  private customersService = inject(CustomersService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
  private authFacade = inject(AuthFacade);
  private router = inject(Router);
  private vexiHosts = inject(VexiUiHostRegistry);

  stats = signal<CustomerStats | null>(null);
  customers = signal<Customer[]>([]);

  loading = signal(false);
  actionLoading = signal(false);
  private storeId = signal<string | null>(null);

  private readonly listUrl = inject(ListUrlStateService);
  private readonly restored = this.listUrl.read(LIST_URL);
  readonly initialSearch = this.restored.search;
  readonly initialLocation: CustomerLocationFilter = {
    state_province: this.restored.values['state_province'] as string | undefined,
    city: this.restored.values['city'] as string | undefined,
  };
  private readonly restoredCrm: CustomerCrmFilter = {
    segment_id: Number(this.restored.values['segment_id']) || undefined,
    tag_id: Number(this.restored.values['tag_id']) || undefined,
  };

  // Pagination
  page = signal(this.restored.page);
  limit = signal(initialPageSize(10));
  totalItems = signal(0);
  private searchQuery = signal(this.initialSearch);
  private readonly locationFilter = signal<CustomerLocationFilter>(this.initialLocation);
  /** Segmento/etiqueta elegidos; el backend los aplica en la consulta. */
  readonly crmFilter = signal<CustomerCrmFilter>(this.restoredCrm);
  /** «Ver lo importado»: importación que filtra la lista, o vacío. */
  readonly importRun = signal((this.restored.values[IMPORT_RUN_PARAM] as string | undefined) ?? '');
  /** Valores vivos de la tienda para los dos filtros nuevos. */
  readonly filterOptions = signal<CustomerFilterOptions>({ tags: [], segments: [] });

  // Modal
  isModalOpen = signal(false);
  selectedCustomer = signal<Customer | null>(null);

  /**
   * Captura la dirección emitida por `<app-customer-modal>` en crear-mode
   * (`addressData` output). El modal emite `save` primero y `addressData`
   * justo después, pero el padre solo conoce el nuevo `customer_id` tras la
   * respuesta async de `createCustomer`. Guardamos el payload aquí y lo
   * persistimos vía `customersService.createCustomerAddress` en el callback
   * `next` de `onSave`. El signal se limpia tanto en éxito como en error para
   * evitar reutilizar una dirección de una sesión anterior.
   */
  private pendingAddress = signal<AddressPayload | null>(null);
  readonly hasPendingAddress = computed(() => this.pendingAddress() !== null);

  /** Cambio de dirección pendiente en editar-mode (se guarda después del cliente). */
  private pendingAddressEdit = signal<PendingCustomerAddressEdit | null>(null);

  /** Cliente existente cuando crear chocó por documento (abre el diálogo). */
  readonly duplicateExisting = signal<ExistingCustomerSummary | null>(null);
  readonly addingLocation = signal(false);

  // Bulk Upload Modal
  isBulkUploadModalOpen = signal(false);
  isAiImportModalOpen = signal(false);

  // The customer form lives in the child modal, so fillForm reaches it
  // through the child's own fill method — never by writing the service.
  private readonly customerForm = viewChild(CustomerModalComponent);
  private readonly customerList = viewChild(CustomerListComponent);

  // ── Host de Vexi ────────────────────────────────────────────────────────
  //
  // Adaptador y no `implements VexiUiHost`: esta clase ya define
  // `openModal(customer?: Customer)`, y la interfaz declara `openModal(id: string)`.
  // Implementarla en el componente obligaría a renombrar el método que usa la
  // plantilla, así que el adaptador traduce entre los dos contratos.
  private readonly vexiHostAdapter: VexiUiHost = {
    vexiModuleKey: 'customers',
    readScreen: () => ({
      module_key: 'customers',
      title: 'Clientes',
      visible_count: this.customers().length,
      selection: this.selectedCustomer()
        ? customerDisplayName(this.selectedCustomer(), '')
        : null,
      filters: { search: this.searchQuery() || undefined },
      form_fields: this.isModalOpen()
        ? [...CUSTOMER_MODAL_FILLABLE_FIELDS]
        : undefined,
      open_modal: this.vexiOpenModal(),
      page: this.page(),
      limit: this.limit(),
      total: this.totalItems(),
      total_pages: Math.max(1, Math.ceil(this.totalItems() / this.limit())),
      notes: this.loading()
        ? 'La lista todavía está cargando.'
        : this.isModalOpen()
          ? 'Hay una ficha de cliente abierta.'
          : this.isBulkUploadModalOpen()
            ? 'La carga masiva de clientes está abierta.'
            : `En esta página se ven ${this.customers().length}; hay ${this.totalItems()} en total (página ${this.page()}).`,
    }),
    listActions: () => [
      { id: 'nuevo_cliente', label: 'Abrir el formulario de nuevo cliente' },
      { id: 'carga_masiva', label: 'Abrir la carga masiva de clientes' },
    ],
    runAction: async (id) => {
      switch (id) {
        case 'nuevo_cliente':
          this.openCreateModal();
          return {
            status: 'needs_user_input' as const,
            message:
              'Abrí el formulario de nuevo cliente, vacío y sin guardar. La persona tiene que completarlo.',
          };
        case 'carga_masiva':
          this.openBulkUploadModal();
          return {
            status: 'needs_user_input' as const,
            message: 'Abrí la carga masiva de clientes para que suba el archivo desde ahí.',
          };
        default:
          return {
            status: 'not_found' as const,
            message: `La pantalla de Clientes no tiene una acción "${id}".`,
          };
      }
    },
    setFilter: async (values) => {
      const applied: string[] = [];
      const ignored: string[] = [];
      let note: string | undefined;

      if (typeof values['search'] === 'string') {
        // `onSearch` resetea la página; escribir el signal a mano dejaría a la
        // persona en la página 4 de un resultado que tiene una sola.
        this.onSearch(values['search']);
        applied.push(`búsqueda "${values['search']}"`);
      }

      if (values['limit'] !== undefined) {
        const limit = Number(values['limit']);
        if (Number.isInteger(limit) && limit > 0 && limit <= 100) {
          this.changeLimit(limit);
          applied.push(`${limit} por página`);
        } else {
          ignored.push('limit');
        }
      }

      if (values['page'] !== undefined) {
        const totalPages = Math.max(
          1,
          Math.ceil(this.totalItems() / this.limit()),
        );
        let page = Math.floor(Number(values['page']));
        if (!Number.isFinite(page)) {
          ignored.push('page');
        } else {
          // La página explícita se aplica DESPUÉS del filtro: `onSearch`
          // reseteó a 1 y el pedido es aterrizar en la pedida.
          if (page < 1) page = 1;
          if (page > totalPages) {
            note = `Pediste la página ${page} pero solo hay ${totalPages}; te dejé en la última.`;
            page = totalPages;
          }
          this.onPageChange(page);
          applied.push(`página ${page}`);
        }
      }

      if (values['sort'] !== undefined) {
        ignored.push('sort');
      }

      for (const key of Object.keys(values)) {
        if (!['search', 'limit', 'page', 'sort'].includes(key)) {
          ignored.push(key);
        }
      }

      if (!applied.length) {
        return {
          status: 'not_found' as const,
          message:
            'La lista de Clientes solo filtra por búsqueda y página con page/limit. No ordena (el backend no expone sort).',
        };
      }

      // Sin conteo: los handlers recargan de forma asíncrona, así que
      // `customers()` acá sigue siendo la página anterior. Prometer un número
      // que no se ha leído es exactamente lo que el lazo cerrado viene a evitar.
      return {
        status: 'ok' as const,
        message:
          `Apliqué ${applied.join(', ')} en clientes. La lista se está recargando; si necesitas el conteo, léelo de la pantalla después.` +
          (ignored.length
            ? ` No apliqué ${ignored.join(', ')} porque esta lista no lo soporta.`
            : ''),
        detail: note ? { note } : undefined,
      };
    },
    fillForm: async (values) => {
      const form = this.customerForm();
      if (!form) {
        return {
          status: 'error' as const,
          message: 'El formulario de cliente no está montado en esta pantalla.',
        };
      }

      if (!this.isModalOpen()) {
        this.openCreateModal();
      }

      const result = form.vexiFillForm(values);
      const unknownNote = result.unknown.length
        ? ` No reconocí ${result.unknown.join(', ')}.`
        : '';

      if (!result.valid) {
        return {
          status: 'needs_user_input' as const,
          message:
            `Dejé la ficha de cliente llena con ${result.applied.join(', ') || 'nada nuevo'}, pero todavía falta: ` +
            result.validation_errors.map((e) => e.message).join('; ') +
            `.${unknownNote} Nada se guardó.`,
          detail: { validation_errors: result.validation_errors },
        };
      }

      return {
        status: 'ok' as const,
        message:
          `Dejé la ficha de cliente llena (${result.applied.join(', ')}) y válida, lista para revisar.` +
          `${unknownNote} Nada se guardó.`,
      };
    },
    openModal: (id) => this.vexiHostAdapter.runAction!(id),
    closeModal: async () => {
      const open = this.vexiOpenModal();
      if (!open) {
        return {
          status: 'not_found' as const,
          message: 'No hay ningún modal abierto en Clientes.',
        };
      }
      this.closeModal();
      this.isBulkUploadModalOpen.set(false);
      return {
        status: 'ok' as const,
        message: `Cerré ${open.title}.`,
      };
    },
    refresh: () => {
      this.loadCustomers();
      this.loadStats();
      return { status: 'ok' as const, message: 'Recargué la lista de clientes.' };
    },
    whenReady: () => vexiWhenReady(() => this.loading()),
  };

  constructor() {
    // Asegurar que la moneda esté cargada
    this.currencyService.loadCurrency();

    this.vexiHosts.register(this.vexiHostAdapter);
    this.destroyRef.onDestroy(() => this.vexiHosts.unregister(this.vexiHostAdapter));

    // Subscribe to userStore$ observable to get the store ID
    this.authFacade.userStore$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((store: any) => {
        const storeId = store?.id;
        if (storeId && !this.storeId()) {
          this.storeId.set(String(storeId));
          this.loadStats();
        }
      });

    this.loadFilterOptions();
    this.loadCustomers();
  }

  loadStats() {
    if (!this.storeId()) return;

    this.customersService
      .getStats(parseInt(this.storeId()!, 10))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stats: CustomerStats) => this.stats.set(stats),
        error: (error: any) => {
          console.error('Error loading stats:', error);
          this.toastService.error(
            translateCustomerError(error, 'No se pudieron cargar las estadísticas'),
            'Error al cargar estadísticas',
          );
        },
      });
  }

  /** Consulta en curso de la lista: una nueva la reemplaza, para que no responda después. */
  private listRequest?: Subscription;

  loadCustomers() {
    this.loading.set(true);
    this.listRequest?.unsubscribe();
    this.listRequest = this.customersService
      .getCustomers(this.page(), this.limit(), {
        search: this.searchQuery(),
        ...this.locationFilter(),
        ...this.crmFilter(),
        import_run: this.importRun() || undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const last = lastPageIfEmptied(response.data.length, response.meta.total, this.page(), this.limit());
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.customers.set(response.data);
          this.totalItems.set(response.meta.total);
          this.loading.set(false);
        },
        error: (error) => {
          this.loading.set(false);
          this.toastService.error(
            translateCustomerError(error, 'No se pudieron cargar los clientes'),
            'Error al cargar clientes',
          );
        },
      });
  }

  /** Deja los filtros en la URL y recarga la lista. */
  private saveAndLoad() {
    const { state_province, city } = this.locationFilter();
    const { segment_id, tag_id } = this.crmFilter();
    this.listUrl.write(LIST_URL, {
      search: this.searchQuery(),
      page: this.page(),
      values: {
        state_province: state_province ?? null,
        city: city ?? null,
        segment_id: segment_id ? String(segment_id) : null,
        tag_id: tag_id ? String(tag_id) : null,
        [IMPORT_RUN_PARAM]: this.importRun() || null,
      },
    });
    this.loadCustomers();
  }

  onSearch(query: string) {
    this.searchQuery.set(query);
    this.page.set(1);
    this.saveAndLoad();
  }

  onCrmFilter(filter: CustomerCrmFilter) {
    this.crmFilter.set(filter);
    this.page.set(1);
    this.saveAndLoad();
  }

  onImportRunRemoved() {
    this.importRun.set('');
    this.page.set(1);
    this.saveAndLoad();
  }

  /**
   * Segmentos y etiquetas de la tienda. Sin datos, el filtro correspondiente no
   * aparece (el componente oculta el selector con la lista vacia).
   */
  private loadFilterOptions() {
    this.customersService
      .getFilterOptions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (options) => this.setFilterOptions(options ?? { tags: [], segments: [] }),
        error: () => this.setFilterOptions({ tags: [], segments: [] }),
      });
  }

  /** Un segmento o etiqueta que ya no se ofrece no debe filtrar sin poder quitarse. */
  private setFilterOptions(options: CustomerFilterOptions) {
    this.filterOptions.set(options);
    const { segment_id, tag_id } = this.crmFilter();
    const known: CustomerCrmFilter = {
      segment_id: options.segments.some((s) => s.id === segment_id) ? segment_id : undefined,
      tag_id: options.tags.some((t) => t.id === tag_id) ? tag_id : undefined,
    };
    if (known.segment_id === segment_id && known.tag_id === tag_id) return;
    this.customerList()?.setCrmValues(known);
    this.onCrmFilter(known);
  }

  onLocationFilter(filter: CustomerLocationFilter) {
    this.locationFilter.set(filter);
    this.page.set(1);
    this.saveAndLoad();
  }

  onPageChange(page: number) {
    this.page.set(page);
    this.saveAndLoad();
  }

  /** Cambiar filas por página vuelve a la 1, igual que un cambio de filtro. */
  changeLimit(limit: number) {
    this.limit.set(limit);
    this.page.set(1);
    this.saveAndLoad();
  }

  openCreateModal() {
    this.openModal();
  }

  /**
   * Vista dedicada de edición masiva (QUI: clientes en lote). Vive fuera de esta
   * página porque tiene su propio estado (selección, filtros, preview) y no
   * comparte ni el modal ni la paginación del listado.
   */
  openBulkEdit(): void {
    void this.router.navigate(['/admin/customers/bulk-edit']);
  }

  openEditModal(customer: Customer) {
    this.openModal(customer);
  }

  openModal(customer?: Customer) {
    this.selectedCustomer.set(customer || null);
    this.isModalOpen.set(true);
  }

  closeModal() {
    this.isModalOpen.set(false);
    this.selectedCustomer.set(null);
    this.pendingAddressEdit.set(null);
  }

  /** El modal abierto en forma accionable (U-5): `ui_close_modal` cierra este. */
  private vexiOpenModal(): { id: string; title: string } | undefined {
    if (this.isModalOpen())
      return { id: 'ficha_cliente', title: 'la ficha de cliente' };
    if (this.isBulkUploadModalOpen())
      return { id: 'carga_masiva', title: 'la carga masiva' };
    return undefined;
  }

  onSave(data: CreateCustomerRequest) {
    this.actionLoading.set(true);

    const editingCustomer = this.selectedCustomer();
    const isCreate = !editingCustomer;

    if (!isCreate) {
      const addressEdit = this.pendingAddressEdit();
      this.pendingAddressEdit.set(null);

      this.customersService
        .updateCustomer(editingCustomer.id, data)
        .pipe(
          switchMap(() => {
            if (!addressEdit) {
              return of({ addressFailed: false });
            }
            const addressReq$ =
              addressEdit.existingAddressId != null
                ? this.customersService.updateCustomerAddress(
                    addressEdit.existingAddressId,
                    addressEdit.dto,
                  )
                : this.customersService.createCustomerAddress(addressEdit.dto);
            return addressReq$.pipe(
              map(() => ({ addressFailed: false })),
              catchError((err: unknown) => {
                console.error('Error persisting customer address:', err);
                // Completar el código DANE no lo pidió la persona: no se avisa.
                return of({ addressFailed: !addressEdit.municipalityCodeOnly });
              }),
            );
          }),
          takeUntilDestroyed(this.destroyRef),
          finalize(() => this.actionLoading.set(false)),
        )
        .subscribe({
          next: ({ addressFailed }) => {
            if (addressFailed) {
              this.toastService.warning(
                'Se actualizaron los datos del cliente, pero no se pudo guardar la dirección.',
              );
            } else {
              this.toastService.success('Cliente actualizado correctamente');
            }
            this.closeModal();
            this.loadCustomers();
            this.customersService.invalidateCache(
              parseInt(this.storeId()!, 10),
            );
            this.loadStats();
          },
          error: (error) => {
            console.error('Error saving customer:', error);
            this.toastService.error(
              translateCustomerError(error),
              'Error al actualizar cliente',
            );
          },
        });
      return;
    }

    this.customersService
      .createCustomer(data)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.actionLoading.set(false)),
      )
      .subscribe({
        next: (customer: Customer) => {
          this.toastService.success('Cliente creado correctamente');
          const addr = this.pendingAddress();
          this.pendingAddress.set(null);
          if (addr) {
            this.persistCustomerAddress(customer.id, addr);
          }
          this.closeModal();
          this.loadCustomers();
          // `getStats` has a 30s in-memory cache; invalidate it so the cards
          // reflect the new totals (the cached observable would otherwise
          // replay the previous count for up to 30s after the mutation).
          this.customersService.invalidateCache(
            parseInt(this.storeId()!, 10),
          );
          this.loadStats(); // Refresh stats too
        },
        error: (error) => {
          console.error('Error saving customer:', error);
          // Documento ya registrado: en vez del toast, preguntar qué hacer.
          // La dirección pendiente se conserva para poder agregarla como
          // ubicación del cliente existente.
          const existing = extractDocumentConflict(error);
          if (existing) {
            this.duplicateExisting.set(existing);
            return;
          }
          // Limpiar la dirección pendiente si la creación falló, para no
          // arrastrarla a una próxima alta.
          this.pendingAddress.set(null);
          this.toastService.error(
            translateCustomerError(error),
            'Error al crear cliente',
          );
        },
      });
  }

  /** «Editar cliente existente»: cierra el alta y abre la edición del existente. */
  onDuplicateEdit(): void {
    const existing = this.duplicateExisting();
    if (!existing) return;
    this.customersService
      .getCustomer(existing.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (customer) => {
          this.duplicateExisting.set(null);
          this.pendingAddress.set(null);
          this.openModal(customer);
        },
        error: (error) =>
          this.toastService.error(
            translateCustomerError(error, 'No se pudo cargar el cliente'),
          ),
      });
  }

  /** «Agregar a esta tienda» (QUI-1265): enlaza al cliente de la otra tienda. */
  onDuplicateAddToStore(): void {
    const existing = this.duplicateExisting();
    if (!existing?.email || this.addingLocation()) return;
    this.addingLocation.set(true);
    this.customersService
      .addToStoreByEmail(existing.email)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.addingLocation.set(false)),
      )
      .subscribe({
        next: (customer) => {
          this.toastService.success(
            `${customerDisplayName(customer, 'El cliente')} ya está en esta tienda`,
          );
          this.duplicateExisting.set(null);
          this.pendingAddress.set(null);
          this.closeModal();
          this.loadCustomers();
          this.customersService.invalidateCache(parseInt(this.storeId()!, 10));
          this.loadStats();
        },
        error: (error) =>
          this.toastService.error(
            translateCustomerError(error, 'No se pudo agregar el cliente a esta tienda'),
          ),
      });
  }

  /** «Agregar como nueva ubicación»: guarda la dirección del formulario en el existente. */
  onDuplicateAddLocation(siteName: string): void {
    const existing = this.duplicateExisting();
    const address = this.pendingAddress();
    if (!existing || !address) return;
    this.addingLocation.set(true);
    // QUI-1265 — el de otra tienda se enlaza primero, con sus validaciones.
    const ready$: Observable<Customer | null> =
      existing.in_store === false && existing.email
        ? this.customersService.addToStoreByEmail(existing.email)
        : of(null);
    ready$
      .pipe(
        switchMap((linked) =>
          this.customersService
            .addCustomerLocation(
              existing.id,
              addressToLocationPayload(address, siteName),
            )
            .pipe(map((result) => ({ ...result, customer: linked ?? existing }))),
        ),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.addingLocation.set(false)),
      )
      .subscribe({
        next: (result) => {
          const name = customerDisplayName(result.customer, 'el cliente');
          if (result.created) {
            this.toastService.success(`Ubicación agregada a ${name}`);
          } else {
            this.toastService.info('La ubicación ya estaba registrada');
          }
          this.duplicateExisting.set(null);
          this.pendingAddress.set(null);
          this.closeModal();
          this.router.navigate(['/admin/customers', existing.id], {
            queryParams: { tab: 'ubicaciones' },
          });
        },
        error: (error) =>
          this.toastService.error(
            translateCustomerError(error, 'No se pudo agregar la ubicación'),
            'Error al agregar ubicación',
          ),
      });
  }

  /** «Cancelar»: cierra el diálogo y deja el formulario como estaba. */
  onDuplicateCancel(): void {
    this.duplicateExisting.set(null);
    // El formulario la vuelve a emitir al reintentar; guardada aquí, la
    // recibiría el siguiente cliente que se cree sin dirección.
    this.pendingAddress.set(null);
  }

  /**
   * Handler del output `addressData` del customer-modal en crear-mode. Solo
   * captura el payload; la persistencia ocurre en `onSave` tras crear el
   * cliente (cuando ya hay `customer_id`).
   */
  onAddressData(payload: AddressPayload): void {
    this.pendingAddress.set(payload);
  }

  /**
   * Handler del output `addressEdit` del customer-modal en editar-mode. Solo
   * captura el cambio pendiente; se guarda en `onSave` después de que
   * `updateCustomer` tenga éxito.
   */
  onAddressEdit(edit: PendingCustomerAddressEdit | null): void {
    this.pendingAddressEdit.set(edit);
  }

  /**
   * Mapea `AddressPayload` (claves del schema Prisma: address_line1,
   * state_province, country_code) al DTO del backend (`address_line_1`,
   * `state`, `country` con guion bajo y nombres cortos) y persiste la
   * dirección de envío vía `POST /store/addresses`. No bloquea el flujo
   * principal del cliente: un fallo aquí solo emite un toast.
   */
  private persistCustomerAddress(customerId: number, payload: AddressPayload): void {
    const dto = {
      address_line_1: payload.address_line1 ?? '',
      address_line_2: payload.address_line2 ?? undefined,
      city: payload.city ?? '',
      state: payload.state_province ?? '',
      country: payload.country_code ?? '',
      postal_code: payload.postal_code ?? undefined,
      type: 'shipping' as const,
      is_primary: true,
      customer_id: customerId,
      latitude: payload.latitude != null ? String(payload.latitude) : undefined,
      longitude: payload.longitude != null ? String(payload.longitude) : undefined,
      // Código DANE del municipio: sin él la factura electrónica de este
      // cliente queda bloqueada por `CITY_CODE_REQUIRED`.
      municipality_code: payload.municipality_code || undefined,
    };
    this.customersService
      .createCustomerAddress(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success('Dirección de envío guardada.');
          // Refrescar la lista para que el detalle del cliente muestre la
          // dirección recién creada si el usuario abre el cliente.
          this.loadCustomers();
        },
        error: (err: unknown) => {
          console.error('Error persisting customer address:', err);
          this.toastService.error(
            'No se pudo guardar la dirección de envío. El cliente fue creado correctamente.',
          );
        },
      });
  }

  formatRevenue(value: number): string {
    return this.currencyService.format(value || 0);
  }

  onViewDetail(customer: Customer) {
    this.router.navigate(['/admin/customers', customer.id]);
  }

  onDelete(customer: Customer) {
    this.dialogService
      .confirm({
        title: '¿Eliminar cliente?',
        message: `Esta acción no se puede deshacer. Se eliminará a ${customerDisplayName(customer, 'este cliente')}.`,
        confirmVariant: 'danger',
        confirmText: 'Eliminar',
        cancelText: 'Cancelar',
      })
      .then((confirmed) => {
        if (confirmed) {
          this.customersService
            .deleteCustomer(customer.id)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: () => {
                this.toastService.success('Cliente eliminado');
                this.loadCustomers();
                // `getStats` has a 30s in-memory cache; invalidate it so the
                // cards drop by one after the delete instead of replaying the
                // pre-delete counts from the cache.
                this.customersService.invalidateCache(
                  parseInt(this.storeId()!, 10),
                );
                this.loadStats();
              },
              error: (error) => {
                this.toastService.error(
                  translateCustomerError(error, 'No se pudo eliminar el cliente'),
                  'Error al eliminar cliente',
                );
              },
            });
        }
      });
  }

  openBulkUploadModal() {
    this.isBulkUploadModalOpen.set(true);
  }

  onBulkUploadComplete() {
    this.loadCustomers();
    // `getStats` has a 30s in-memory cache; invalidate it so the cards
    // reflect the bulk-imported customers instead of replaying stale counts.
    this.customersService.invalidateCache(parseInt(this.storeId()!, 10));
    this.loadStats();
  }
}
