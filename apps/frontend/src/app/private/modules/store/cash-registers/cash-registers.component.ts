import { printFailureMessage } from '../../../../shared/services/vendix-print/direct-print.service';
import { Component, signal, computed, effect, inject, DestroyRef } from '@angular/core';
import {
  FormsModule,
  FormBuilder,
  FormControl,
  FormGroup,
  Validators,
  ReactiveFormsModule,
} from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import { CardComponent } from '../../../../shared/components/card/card.component';
import {
  ToastService,
  StatsComponent,
  DialogService,
  ButtonComponent,
  IconComponent,
  ListSearchBarComponent,
  ResponsiveDataViewComponent,
  TableColumn,
  TableAction,
  ItemListCardConfig,
  ModalComponent,
  InputComponent,
  PaginationComponent,
  SelectorComponent,
  SelectorOption,
  FilterConfig,
  FilterValues,
} from '../../../../shared/components/index';
import {
  StickyHeaderComponent,
  StickyHeaderTab,
} from '../../../../shared/components/index';
import {
  PosCashRegisterService,
  CashRegister,
  CashRegisterSession,
  cashDifferenceWord,
} from '../pos/services/pos-cash-register.service';
import {
  PosSessionDetailModalComponent,
  takeCashSessionReturnParam,
} from '../pos/components/pos-session-detail-modal.component';
import { PosSessionCloseModalComponent } from '../pos/components/pos-session-close-modal.component';
import { CashSessionReportPrintService } from '../pos/services/cash-session-report-print.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { LocationsService } from '../inventory/services/locations.service';
import { InventoryLocation } from '../inventory/interfaces';
import { extractApiErrorMessage } from '../../../../core/utils/api-error-handler';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';
import { initialPageSize } from '../../../../shared/utils/panel-reading.util';

type CashRegistersTab = 'registers' | 'sessions' | 'closings';

const SESSIONS_PAGE_SIZE = 50;

@Component({
  selector: 'app-cash-registers',
  standalone: true,
  imports: [
    FormsModule,
    ReactiveFormsModule,
    CardComponent,
    StatsComponent,
    ButtonComponent,
    IconComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    StickyHeaderComponent,
    ModalComponent,
    InputComponent,
    PaginationComponent,
    SelectorComponent,
    PosSessionDetailModalComponent,
    PosSessionCloseModalComponent,
  ],
  template: `
    <div class="w-full md:space-y-4">
      <app-sticky-header
        title="Cajas"
        subtitle="Cajas, sesiones y cierres"
        icon="monitor"
        [tabs]="tabs"
        [activeTab]="active_tab()"
        (tabChanged)="onTabChange($event)"
      ></app-sticky-header>

      <!-- Stats: Sticky on mobile, static on desktop -->
      <div
        class="stats-container sticky top-header-tabs z-20 bg-background md:static md:bg-transparent"
      >
        <app-stats
          title="Cajas Activas"
          [value]="active_registers_count()"
          iconName="monitor"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
        ></app-stats>
        <app-stats
          title="Sesiones Abiertas"
          [value]="open_sessions_count()"
          iconName="unlock"
          iconBgColor="bg-green-100"
          iconColor="text-green-600"
        ></app-stats>
        <app-stats
          title="Cierres Hoy"
          [value]="closed_today_count()"
          iconName="lock"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-600"
        ></app-stats>
        <app-stats
          title="Diferencia Total"
          [value]="total_difference_display()"
          [smallText]="total_difference_note()"
          [iconName]="(total_difference() ?? 0) < 0 ? 'trending-down' : 'trending-up'"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-600"
        ></app-stats>
      </div>

      <!-- Tab: Cajas -->
      @if (active_tab() === 'registers') {
        <app-card [responsive]="true" [padding]="false">
          <!-- Sticky search header -->
          <app-list-search-bar
            offset="header-tabs"
            [title]="(shows_inactive() ? 'Cajas Desactivadas (' : 'Cajas Registradoras (') + filtered_registers().length + ')'"
            placeholder="Buscar cajas..."
            [searchValue]="registers_search_term()"
            (termChange)="onRegistersSearchChange($event)"
            [filters]="registers_filter_configs"
            [filterValues]="registers_filter_values()"
            (filterChange)="onRegistersFilterChange($event)"
            (clearAllFilters)="onRegistersFilterChange({})"
          >
            <app-button
              variant="outline"
              size="md"
              (clicked)="openRegisterModal()"
              customClasses="w-10 sm:w-11 !px-0 bg-surface shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none !rounded-[10px] shrink-0"
              title="Nueva Caja"
            >
              <app-icon slot="icon" name="plus" [size]="18"></app-icon>
            </app-button>
          </app-list-search-bar>

          @if (!is_loading_registers() && no_active_registers()) {
            <p class="px-3 pt-3 text-sm text-text-secondary md:px-6" role="status">
              No hay cajas activas. Activa una para poder abrir turno.
            </p>
          }

          <!-- Data View -->
          @if (!is_loading_registers() && filtered_registers().length > 0) {
            <div class="px-2 pb-2 pt-3 md:p-4">
              <app-responsive-data-view
                [data]="filtered_registers()"
                [columns]="registers_table_columns"
                [cardConfig]="registers_card_config"
                [actions]="registers_table_actions"
                [loading]="is_loading_registers()"
                emptyMessage="No hay cajas registradas"
                emptyIcon="monitor"
              ></app-responsive-data-view>
            </div>
          }

          <!-- Loading State -->
          @if (is_loading_registers()) {
            <div class="p-4 md:p-6 text-center">
              <div
                class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
              ></div>
              <p class="mt-2 text-text-secondary">Cargando cajas...</p>
            </div>
          }

          <!-- Empty State -->
          @if (!is_loading_registers() && filtered_registers().length === 0) {
            <div class="p-8 text-center">
              <div
                class="w-12 h-12 mx-auto mb-3 rounded-full bg-gray-100 flex items-center justify-center"
              >
                <app-icon
                  name="monitor"
                  [size]="24"
                  class="text-gray-400"
                ></app-icon>
              </div>
              @if (registers_search_term()) {
                <p class="text-sm text-text-secondary">
                  No se encontraron cajas con ese criterio
                </p>
              } @else if (shows_inactive()) {
                <p class="text-sm text-text-secondary">
                  No hay cajas desactivadas
                </p>
              } @else {
                <p class="text-sm text-text-secondary">
                  No hay cajas registradas
                </p>
                <p class="text-xs text-gray-400 mt-1">
                  Crea tu primera caja registradora
                </p>
              }
            </div>
          }
        </app-card>
      }

      <!-- Tabs: Sesiones (todas) y Cierres (solo cerradas) -->
      @if (active_tab() !== 'registers') {
        <app-card [responsive]="true" [padding]="false">
          <!-- Sticky search header -->
          <app-list-search-bar
            offset="header-tabs"
            [title]="session_view().title + ' (' + session_count() + ')'"
            [placeholder]="session_view().placeholder"
            [searchValue]="sessions_search_term()"
            (termChange)="onSessionsSearchChange($event)"
            [filters]="sessions_filter_configs"
            [filterValues]="sessions_filter_values()"
            (filterChange)="onSessionsFilterChange($event)"
            (clearAllFilters)="onSessionsFilterChange({})"
          />

          <!-- Data View -->
          @if (!session_view().loading && filtered_sessions().length > 0) {
            <div class="px-2 pb-2 pt-3 md:p-4">
              <app-responsive-data-view
                [data]="filtered_sessions()"
                [columns]="session_view().columns"
                [cardConfig]="session_view().card"
                [actions]="sessions_table_actions"
                [loading]="session_view().loading"
                [emptyMessage]="session_view().empty"
                emptyIcon="clock"
              ></app-responsive-data-view>
            </div>
          }

          <!-- Loading State -->
          @if (session_view().loading) {
            <div class="p-4 md:p-6 text-center">
              <div
                class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
              ></div>
              <p class="mt-2 text-text-secondary">Cargando...</p>
            </div>
          }

          <!-- Empty State -->
          @if (!session_view().loading && filtered_sessions().length === 0) {
            <div class="p-8 text-center">
              <div
                class="w-12 h-12 mx-auto mb-3 rounded-full bg-gray-100 flex items-center justify-center"
              >
                <app-icon
                  name="clock"
                  [size]="24"
                  class="text-gray-400"
                ></app-icon>
              </div>
              @if (sessions_search_term() || sessions_date_params()) {
                <p class="text-sm text-text-secondary">
                  Sin resultados
                </p>
              } @else {
                <p class="text-sm text-text-secondary">
                  {{ session_view().empty }}
                </p>
                @if (active_tab() === 'sessions') {
                  <p class="text-xs text-gray-400 mt-1">
                    Las sesiones aparecen al abrir una caja desde el POS
                  </p>
                }
              }
            </div>
          }

          <!-- La búsqueda es sobre la página visible: sin resultados aquí, se puede seguir a la otra -->
          @if (!session_view().loading && session_total_pages() > 1) {
            <div class="flex justify-center px-2 pb-4">
              <app-pagination
                [currentPage]="session_view().page"
                [totalPages]="session_total_pages()"
                [total]="session_view().total"
                [limit]="sessions_page_size"
                infoStyle="range"
                (pageChange)="onSessionsPageChange($event)"
              />
            </div>
          }
        </app-card>
      }

      <!-- Register CRUD Modal -->
      <app-modal
        [isOpen]="show_register_modal()"
        [title]="editing_register() ? 'Editar Caja' : 'Nueva Caja'"
        [subtitle]="
          editing_register()
            ? 'Modifica los datos de la caja'
            : 'Configura una nueva caja registradora'
        "
        size="md"
        (closed)="closeRegisterModal()"
      >
        <div slot="header">
          <div
            class="w-10 h-10 rounded-xl bg-blue-50 flex items-center justify-center border border-blue-100"
          >
            <app-icon
              name="monitor"
              [size]="20"
              class="text-blue-600"
            ></app-icon>
          </div>
        </div>

        <form [formGroup]="register_form" class="space-y-4">
          <app-input
            formControlName="name"
            label="Nombre"
            placeholder="Ej: Caja Principal"
            type="text"
            [size]="'md'"
            [required]="true"
            [error]="getFieldError('name')"
          ></app-input>

          <app-input
            formControlName="code"
            label="Código"
            placeholder="Ej: CAJA-01"
            type="text"
            [size]="'md'"
            [required]="true"
            helperText="Identificador único para esta caja"
            [error]="getFieldError('code')"
          ></app-input>

          <app-input
            formControlName="description"
            label="Descripción"
            placeholder="Ej: Caja del mostrador principal"
            type="text"
            [size]="'md'"
          ></app-input>

          <app-input
            formControlName="default_opening_amount"
            label="Monto de Apertura por Defecto"
            placeholder="0"
            [currency]="true"
            [size]="'md'"
            helperText="Monto sugerido al abrir esta caja"
          ></app-input>

          <!-- Bodega: override opcional, u obligatoria con "Bodega de la caja" -->
          <div class="space-y-1">
            @if (is_register_scope()) {
              <app-selector
                formControlName="location_id"
                label="Bodega de la caja"
                [options]="location_options()"
                placeholder="Seleccionar bodega..."
                [required]="true"
                size="md"
                helpText="Obligatoria: esta caja muestra y vende solo el stock de esta bodega."
              />
              <p class="text-xs text-text-secondary">
                La tienda usa «Bodega de la caja»: sin bodega asignada, la caja
                no se puede abrir.
              </p>
            } @else {
              <app-selector
                formControlName="location_id"
                label="Bodega (override opcional)"
                [options]="location_options()"
                [placeholder]="location_placeholder()"
                size="md"
                helpText="Deja vacío para usar la bodega principal de la tienda."
              />
              <p class="text-xs text-text-secondary">
                Útil si esta caja descuenta stock de una bodega distinta a la
                principal de la tienda.
              </p>
            }
          </div>
        </form>

        <div slot="footer" class="flex justify-end gap-3">
          <app-button variant="ghost" (clicked)="closeRegisterModal()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            size="md"
            (clicked)="onSaveRegister()"
            [disabled]="!register_form.valid || is_saving_register()"
          >
            <app-icon name="save" [size]="16" slot="icon" ></app-icon>
            @if (is_saving_register()) {
              Guardando...
            } @else {
              {{ editing_register() ? 'Guardar Cambios' : 'Crear Caja' }}
            }
          </app-button>
        </div>
      </app-modal>

      <!-- Session Detail Modal -->
      <app-pos-session-detail-modal
        [isOpen]="show_detail_modal()"
        [session]="selected_session"
        (isOpenChange)="show_detail_modal.set($event)"
        (aiSummaryChange)="onAiSummaryChange($event)"
      ></app-pos-session-detail-modal>

      <!--
        QUI-560 — cierre de sesión desde admin. Se reutiliza el modal del POS
        (con su conteo y su resumen de movimientos) en vez de un cierre sin
        conteo: cerrar una caja siempre exige declarar el efectivo contado.
      -->
      <app-pos-session-close-modal
        [isOpen]="show_close_modal()"
        [session]="session_to_close()"
        (isOpenChange)="show_close_modal.set($event)"
        (sessionClosed)="onSessionClosed()"
      ></app-pos-session-close-modal>
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
        width: 100%;
      }
    `,
  ],
})
export class CashRegistersComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly cash_register_service = inject(PosCashRegisterService);
  private readonly locations_service = inject(LocationsService);
  private readonly toast_service = inject(ToastService);
  private readonly dialog_service = inject(DialogService);
  private readonly report_print_service = inject(CashSessionReportPrintService);
  private readonly store_settings_facade = inject(StoreSettingsFacade);

  /** `inventory.pos_stock_scope === 'register_location'` ("Bodega de la caja"). */
  readonly is_register_scope = computed(
    () =>
      this.store_settings_facade.settings()?.inventory?.pos_stock_scope ===
      'register_location',
  );

  // Tabs configuration
  readonly tabs: StickyHeaderTab[] = [
    { id: 'registers', label: 'Cajas', icon: 'monitor' },
    { id: 'sessions', label: 'Sesiones', icon: 'clock' },
    { id: 'closings', label: 'Cierres', icon: 'lock' },
  ];

  readonly active_tab = signal<CashRegistersTab>('registers');

  // Registers state (signals)
  readonly registers = signal<CashRegister[]>([]);
  readonly is_loading_registers = signal(false);

  // Sessions state (signals)
  readonly sessions = signal<CashRegisterSession[]>([]);
  private readonly sessions_total = signal(0);
  readonly is_loading_sessions = signal(false);

  // Cierres: sesiones cerradas, pedidas aparte para que las abiertas no les
  // quiten espacio en la página.
  readonly closings = signal<CashRegisterSession[]>([]);
  readonly is_loading_closings = signal(false);
  private readonly closings_total = signal(0);
  private readonly closings_page = signal(1);
  private closings_request?: Subscription;

  // Aparte de `sessions`: las tarjetas de arriba cuentan sobre las recientes y
  // no deben cambiar al filtrar la lista por fecha ni al pasar de página.
  private readonly sessions_in_range = signal<CashRegisterSession[] | null>(null);
  private readonly range_total = signal(0);
  private readonly sessions_page = signal(1);
  private readonly is_loading_range = signal(false);
  private range_request?: Subscription;

  // Search
  readonly registers_search_term = signal('');
  readonly sessions_search_term = signal('');

  /** Rango de apertura: vale para Sesiones y Cierres, y lo filtra el servidor. */
  readonly sessions_filter_configs: FilterConfig[] = [
    {
      key: 'opened_at',
      label: 'Fecha de apertura',
      type: 'date-range',
      startKey: 'date_from',
      endKey: 'date_to',
      calendar: true,
      withTime: true,
      emptyWhenUnset: true,
    },
  ];
  readonly sessions_filter_values = signal<FilterValues>({});
  readonly sessions_date_params = computed(() => {
    const date_from = this.sessions_filter_values()['date_from'];
    const date_to = this.sessions_filter_values()['date_to'];
    if (!date_from && !date_to) return null;
    return { ...(date_from && { date_from }), ...(date_to && { date_to }) };
  });

  readonly registers_filter_configs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      defaultValue: 'active',
      options: [
        { value: 'active', label: 'Activas' },
        { value: 'inactive', label: 'Desactivadas' },
      ],
    },
  ];
  private readonly wants_inactive = signal(false);
  /** Hay cajas, pero todas están desactivadas. */
  readonly no_active_registers = computed(
    () => this.registers().length > 0 && this.active_registers_count() === 0,
  );
  /** Sin ninguna activa se muestran las desactivadas de una vez, sin filtrar. */
  readonly shows_inactive = computed(
    () => this.wants_inactive() || this.no_active_registers(),
  );
  readonly registers_filter_values = computed<FilterValues>(() => ({
    status: this.shows_inactive() ? 'inactive' : 'active',
  }));

  readonly filtered_registers = computed(() => {
    const term = this.registers_search_term().toLowerCase();
    const data = this.registers().filter(
      (r) => r.is_active !== this.shows_inactive(),
    );
    if (!term) return data;
    return data.filter(
      (r) =>
        r.name?.toLowerCase().includes(term) ||
        r.code?.toLowerCase().includes(term) ||
        r.description?.toLowerCase().includes(term),
    );
  });

  readonly filtered_sessions = computed(() => {
    const term = this.sessions_search_term().toLowerCase();
    const data =
      this.active_tab() === 'closings'
        ? this.closings()
        : (this.sessions_in_range() ?? this.sessions());
    if (!term) return data;
    return data.filter(
      (s) =>
        s.register?.name?.toLowerCase().includes(term) ||
        s.opened_by_user?.first_name?.toLowerCase().includes(term) ||
        s.opened_by_user?.last_name?.toLowerCase().includes(term) ||
        s.status?.toLowerCase().includes(term),
    );
  });

  readonly sessions_page_size = initialPageSize(SESSIONS_PAGE_SIZE);
  readonly session_total_pages = computed(() =>
    Math.ceil(this.session_view().total / this.sessions_page_size),
  );
  /** Con búsqueda, lo encontrado en la página; sin ella, el total del servidor. */
  readonly session_count = computed(() =>
    this.sessions_search_term()
      ? this.filtered_sessions().length
      : this.session_view().total,
  );

  // Stats (computed)
  readonly active_registers_count = computed(
    () => this.registers().filter((r) => r.is_active).length,
  );

  readonly open_sessions_count = computed(
    () => this.sessions().filter((s) => s.status === 'open').length,
  );

  readonly closed_today_count = computed(
    () =>
      this.sessions().filter(
        (s) => s.status === 'closed' && this.isToday(s.closed_at),
      ).length,
  );

  /** De todos los cierres, sumada en el servidor; `null` = sin dato. */
  readonly total_difference = signal<number | null>(null);
  private difference_request?: Subscription;

  readonly total_difference_display = computed(() => {
    const diff = this.total_difference();
    if (diff === null) return '—';
    const sign = cashDifferenceWord(diff) === 'sobra' ? '+' : '';
    return `${sign}${this.currencyService.format(diff)}`;
  });

  readonly total_difference_note = computed(() => {
    const word = cashDifferenceWord(this.total_difference() ?? 0);
    if (!word) return 'Todos los cierres';
    return `${word === 'falta' ? 'Falta' : 'Sobra'} · todos los cierres`;
  });

  // Modal state (signals)
  readonly show_register_modal = signal(false);
  readonly show_detail_modal = signal(false);
  readonly editing_register = signal<CashRegister | null>(null);
  readonly is_saving_register = signal(false);

  // Locations (bodegas) for the override selector
  readonly locations = signal<InventoryLocation[]>([]);

  readonly default_location = computed(
    () => this.locations().find((l) => l.is_default) ?? null,
  );

  readonly location_options = computed<SelectorOption[]>(() =>
    this.locations()
      .filter((l) => l.is_active)
      .map((l) => ({
        value: l.id,
        label: l.is_default ? `${l.name} (principal)` : l.name,
      })),
  );

  readonly location_placeholder = computed(() => {
    const def = this.default_location();
    return def
      ? `Hereda de: ${def.name}`
      : 'Seleccionar bodega...';
  });

  // Session detail
  selected_session: CashRegisterSession | null = null;

  // QUI-560 — cierre de sesión abierta desde admin.
  // `session_to_close` es signal (no campo plano como `selected_session`)
  // porque se pasa a un `input()` del modal, que solo re-lee si la fuente es
  // reactiva.
  readonly show_close_modal = signal(false);
  readonly session_to_close = signal<CashRegisterSession | null>(null);

  // Register form
  register_form: FormGroup;

  // ========== TABLE CONFIG: Registers ==========

  registers_table_columns: TableColumn[] = [
    {
      key: 'name',
      label: 'Nombre',
      sortable: true,
      priority: 1,
      transform: (value: string) => value || 'Sin nombre',
    },
    {
      key: 'code',
      label: 'Código',
      sortable: true,
      priority: 2,
      transform: (value: string) => value || '-',
    },
    {
      key: 'default_opening_amount',
      label: 'Monto Apertura Default',
      sortable: true,
      priority: 3,
      transform: (value: number) =>
        value != null
          ? this.currencyService.format(value)
          : '-',
    },
    {
      key: 'is_active',
      label: 'Estado',
      badge: true,
      priority: 1,
      badgeConfig: {
        type: 'custom',
        colorMap: { true: '#22c55e', false: '#f59e0b' },
      },
      transform: (value: boolean) => (value ? 'Activa' : 'Desactivada'),
    },
    {
      key: 'sessions',
      label: 'Sesión Activa',
      priority: 2,
      transform: (value: CashRegisterSession[], item: CashRegister) => {
        if (value && value.length > 0) {
          const user = value[0].opened_by_user;
          return user ? `${user.first_name} ${user.last_name}` : 'En uso';
        }
        return item.is_active ? 'Libre' : '-';
      },
    },
  ];

  registers_card_config: ItemListCardConfig = {
    titleKey: 'name',
    titleTransform: (item: CashRegister) => item.name || 'Sin nombre',
    subtitleKey: 'code',
    subtitleTransform: (item: CashRegister) => item.code,
    avatarFallbackIcon: 'monitor',
    avatarShape: 'square',
    badgeKey: 'is_active',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: { true: '#22c55e', false: '#f59e0b' },
    },
    badgeTransform: (val: boolean) => (val ? 'Activa' : 'Desactivada'),
    detailKeys: [
      {
        key: 'default_opening_amount',
        label: 'Monto Apertura',
        transform: (val: number) =>
          val != null
            ? this.currencyService.format(val)
            : '-',
      },
      {
        key: 'sessions',
        label: 'Sesión',
        transform: (val: CashRegisterSession[], item: CashRegister) => {
          if (val && val.length > 0) {
            const user = val[0].opened_by_user;
            return user ? `En uso - ${user.first_name}` : 'En uso';
          }
          return item.is_active ? 'Libre' : '-';
        },
      },
    ],
  };

  registers_table_actions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'edit',
      variant: 'info',
      opensDetail: true,
      action: (row: CashRegister) => this.openEditRegisterModal(row),
    },
    {
      label: 'Desactivar',
      icon: 'x',
      variant: 'danger',
      action: (row: CashRegister) => this.confirmDeactivateRegister(row),
      show: (row: CashRegister) => row.is_active,
    },
    {
      label: 'Activar',
      icon: 'power',
      variant: 'success',
      showLabel: true,
      action: (row: CashRegister) => this.activateRegister(row),
      show: (row: CashRegister) => !row.is_active,
    },
  ];

  // ========== TABLE CONFIG: Sessions ==========

  sessions_table_columns: TableColumn[] = [
    {
      key: 'register.name',
      label: 'Caja',
      sortable: true,
      priority: 1,
      transform: (_value: any, item: CashRegisterSession) =>
        item.register?.name || '-',
    },
    {
      key: 'opened_by_user',
      label: 'Cajero',
      priority: 1,
      transform: (_value: any, item: CashRegisterSession) => {
        const user = item.opened_by_user;
        return user ? `${user.first_name} ${user.last_name}` : '-';
      },
    },
    {
      key: 'status',
      label: 'Estado',
      badge: true,
      priority: 1,
      badgeConfig: {
        type: 'custom',
        colorMap: {
          open: '#22c55e',
          closed: '#64748b',
          suspended: '#f59e0b',
        },
      },
      transform: (value: string) => this.getStatusLabel(value),
    },
    {
      key: 'opening_amount',
      label: 'Apertura',
      sortable: true,
      priority: 2,
      transform: (value: number) =>
        value != null
          ? this.currencyService.format(value)
          : '-',
    },
    {
      key: 'expected_closing_amount',
      label: 'Debe haber',
      sortable: true,
      priority: 3,
      transform: (value: number) =>
        value != null ? this.currencyService.format(value) : '-',
    },
    {
      key: 'actual_closing_amount',
      label: 'Contado',
      sortable: true,
      priority: 3,
      transform: (value: number) =>
        value != null
          ? this.currencyService.format(value)
          : '-',
    },
    {
      key: 'difference',
      label: 'Diferencia',
      sortable: true,
      priority: 3,
      transform: (value: number) => {
        if (value == null) return '-';
        const sign = value >= 0 ? '+' : '';
        return `${sign}${this.currencyService.format(value)}`;
      },
    },
    {
      key: 'opened_at',
      label: 'Fecha',
      sortable: true,
      priority: 2,
      transform: (value: string) =>
        value ? new Date(value).toLocaleDateString() : '-',
    },
  ];

  sessions_card_config: ItemListCardConfig = {
    titleKey: 'register',
    titleTransform: (item: CashRegisterSession) =>
      item.register?.name || 'Sin caja',
    subtitleKey: 'opened_by_user',
    subtitleTransform: (item: CashRegisterSession) => {
      const user = item.opened_by_user;
      return user ? `${user.first_name} ${user.last_name}` : '-';
    },
    avatarFallbackIcon: 'clock',
    avatarShape: 'square',
    badgeKey: 'status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: {
        open: '#22c55e',
        closed: '#64748b',
        suspended: '#f59e0b',
      },
    },
    badgeTransform: (val: string) => this.getStatusLabel(val),
    detailKeys: [
      {
        key: 'opening_amount',
        label: 'Apertura',
        transform: (val: number) =>
          val != null
            ? this.currencyService.format(val)
            : '-',
      },
      {
        key: 'expected_closing_amount',
        label: 'Debe haber',
        transform: (val: number) =>
          val != null ? this.currencyService.format(val) : '-',
      },
      {
        key: 'actual_closing_amount',
        label: 'Contado',
        transform: (val: number) =>
          val != null ? this.currencyService.format(val) : '-',
      },
      {
        key: 'difference',
        label: 'Diferencia',
        transform: (val: number) => {
          if (val == null) return '-';
          const sign = val >= 0 ? '+' : '';
          return `${sign}${this.currencyService.format(val)}`;
        },
      },
    ],
    footerKey: 'opened_at',
    footerLabel: 'Fecha',
    footerTransform: (val: string) =>
      val ? new Date(val).toLocaleDateString() : '-',
  };

  private readonly closings_table_columns: TableColumn[] = [
    ...this.sessions_table_columns.filter(
      (column) => column.key !== 'opened_at' && column.key !== 'status',
    ),
    {
      key: 'closed_at',
      label: 'Cierre',
      sortable: true,
      priority: 2,
      transform: (value: string) =>
        value ? new Date(value).toLocaleDateString() : '-',
    },
  ];

  private readonly closings_card_config: ItemListCardConfig = {
    ...this.sessions_card_config,
    footerKey: 'closed_at',
    footerLabel: 'Cierre',
  };

  /** Lo que cambia entre las pestañas Sesiones y Cierres. */
  readonly session_view = computed(() =>
    this.active_tab() === 'closings'
      ? {
          title: 'Cierres',
          placeholder: 'Buscar cierres...',
          empty: 'No hay cierres registrados',
          columns: this.closings_table_columns,
          card: this.closings_card_config,
          loading: this.is_loading_closings(),
          page: this.closings_page(),
          total: this.closings_total(),
        }
      : {
          title: 'Historial de Sesiones',
          placeholder: 'Buscar sesiones...',
          empty: 'No hay sesiones registradas',
          columns: this.sessions_table_columns,
          card: this.sessions_card_config,
          loading: this.is_loading_sessions() || this.is_loading_range(),
          page: this.sessions_page(),
          total: this.sessions_in_range()
            ? this.range_total()
            : this.sessions_total(),
        },
  );

  sessions_table_actions: TableAction[] = [
    {
      label: 'Ver',
      icon: 'eye',
      variant: 'secondary',
      opensDetail: true,
      action: (row: CashRegisterSession) => this.onViewDetail(row),
    },
    {
      // QUI-560 — sin esta acción, una sesión abierta por otro operador no se
      // podía cerrar desde ninguna parte: el POS solo muestra la del usuario
      // actual. Bloquear el apagado de la caja sin ofrecer esta salida
      // convertiría el bug silencioso en un callejón sin salida.
      label: 'Cerrar',
      icon: 'lock',
      variant: 'warning',
      tooltip: 'Cerrar la sesión de caja con conteo',
      show: (row: CashRegisterSession) => row.status === 'open',
      action: (row: CashRegisterSession) => this.onCloseSession(row),
    },
    {
      label: 'Imprimir',
      icon: 'printer',
      variant: 'info',
      tooltip: 'Imprimir el resumen consolidado de la sesión',
      action: (row: CashRegisterSession) => this.onPrintSession(row),
    },
  ];

  /** Mismo ticket que el cierre y el detalle: pide el reporte y lo imprime. */
  private readonly printing_session_id = signal<number | null>(null);

  private onPrintSession(row: CashRegisterSession): void {
    if (this.printing_session_id() !== null) return;
    this.printing_session_id.set(row.id);
    this.cash_register_service
      .getCloseReport(row.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: async (report) => {
          try {
            await this.report_print_service.print(report);
          } catch (error) {
            this.toast_service.error(printFailureMessage(error, 'No se pudo imprimir el resumen de la sesión'));
          } finally {
            this.printing_session_id.set(null);
          }
        },
        error: (err) => {
          this.printing_session_id.set(null);
          this.toast_service.error(extractApiErrorMessage(err));
        },
      });
  }

  constructor() {
    const fb = inject(FormBuilder);

    // QUI-1288 — de vuelta de una orden abierta desde el detalle de una
    // sesión: se reabre ese detalle (la sesión se pide con el scope de tienda).
    const returnSessionId = takeCashSessionReturnParam();
    if (returnSessionId) {
      this.cash_register_service
        .getSessionDetail(returnSessionId)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (session) => {
            if (session) this.onViewDetail(session);
          },
          error: () => undefined,
        });
    }
    this.register_form = fb.group({
      name: ['', [Validators.required, Validators.maxLength(100)]],
      code: ['', [Validators.required, Validators.maxLength(50)]],
      description: [''],
      default_opening_amount: [0, [Validators.min(0)]],
      location_id: new FormControl<number | null>(null),
    });

    // "Bodega de la caja": the warehouse becomes mandatory for every register.
    effect(() => {
      const control = this.register_form.get('location_id')!;
      if (this.is_register_scope()) {
        control.setValidators(Validators.required);
      } else {
        control.clearValidators();
      }
      control.updateValueAndValidity({ emitEvent: false });
    });

    this.loadRegisters();
    this.loadSessions();
    this.loadLocations();
  }

  private loadLocations(): void {
    this.locations_service
      .getLocations({ is_active: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const data = Array.isArray(res?.data) ? res.data : [];
          this.locations.set(data);
        },
        error: () => {
          // Silent: el selector queda vacío y el placeholder sigue funcionando.
          this.locations.set([]);
        },
      });
  }

  // Tab change handler
  onTabChange(tabId: string): void {
    this.active_tab.set(tabId as CashRegistersTab);
    if (tabId === 'closings') this.loadClosings();
  }

  // Search handlers
  onRegistersSearchChange(term: string): void {
    this.registers_search_term.set(term);
  }

  onRegistersFilterChange(values: FilterValues): void {
    this.wants_inactive.set(values['status'] === 'inactive');
  }

  onSessionsSearchChange(term: string): void {
    this.sessions_search_term.set(term);
  }

  onSessionsFilterChange(values: FilterValues): void {
    this.sessions_filter_values.set(values);
    this.sessions_page.set(1);
    this.closings_page.set(1);
    this.loadSessionsInRange();
    if (this.active_tab() === 'closings') this.loadClosings();
  }

  onSessionsPageChange(page: number): void {
    if (this.active_tab() === 'closings') {
      this.closings_page.set(page);
      this.loadClosings();
    } else {
      this.sessions_page.set(page);
      this.loadSessionsInRange();
    }
  }

  // ========== DATA LOADING ==========

  loadRegisters(): void {
    this.is_loading_registers.set(true);
    this.cash_register_service
      .getCashRegisters({ include_inactive: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => {
          this.registers.set(data);
          this.is_loading_registers.set(false);
        },
        error: (error: any) => {
          this.toast_service.error(extractApiErrorMessage(error));
          this.registers.set([]);
          this.is_loading_registers.set(false);
        },
      });
  }

  private loadDifferenceTotal(): void {
    this.difference_request?.unsubscribe();
    this.difference_request = this.cash_register_service
      .getDifferenceTotal()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (total) => this.total_difference.set(total),
        // Sin dato, «—»: una suma parcial diría otra cosa.
        error: () => this.total_difference.set(null),
      });
  }

  loadSessions(): void {
    this.loadSessionsInRange();
    this.loadDifferenceTotal();
    this.is_loading_sessions.set(true);
    this.cash_register_service
      .getSessionHistory({ limit: this.sessions_page_size })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.sessions.set(result.data);
          this.sessions_total.set(result.meta?.total ?? result.data.length);
          this.is_loading_sessions.set(false);
        },
        error: (error: any) => {
          this.toast_service.error(extractApiErrorMessage(error));
          this.sessions.set([]);
          this.sessions_total.set(0);
          this.is_loading_sessions.set(false);
        },
      });
  }

  /** Sesiones del rango o la página elegidos; sin ellos, las más recientes. */
  private loadSessionsInRange(): void {
    this.range_request?.unsubscribe();
    const range = this.sessions_date_params();
    const page = this.sessions_page();
    if (!range && page === 1) {
      this.sessions_in_range.set(null);
      this.is_loading_range.set(false);
      return;
    }
    this.is_loading_range.set(true);
    this.range_request = this.cash_register_service
      .getSessionHistory({
        limit: this.sessions_page_size,
        ...(page > 1 ? { page } : {}),
        ...range,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.sessions_in_range.set(result.data);
          this.range_total.set(result.meta?.total ?? result.data.length);
          this.is_loading_range.set(false);
        },
        error: (error: unknown) => {
          this.toast_service.error(extractApiErrorMessage(error));
          this.sessions_in_range.set([]);
          this.range_total.set(0);
          this.is_loading_range.set(false);
        },
      });
  }

  loadClosings(): void {
    this.closings_request?.unsubscribe();
    const page = this.closings_page();
    this.is_loading_closings.set(true);
    this.closings_request = this.cash_register_service
      .getSessionHistory({
        status: 'closed',
        limit: this.sessions_page_size,
        ...(page > 1 ? { page } : {}),
        ...this.sessions_date_params(),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.closings.set(result.data);
          this.closings_total.set(result.meta?.total ?? result.data.length);
          this.is_loading_closings.set(false);
        },
        error: (error: unknown) => {
          this.toast_service.error(extractApiErrorMessage(error));
          this.closings.set([]);
          this.closings_total.set(0);
          this.is_loading_closings.set(false);
        },
      });
  }

  // ========== REGISTER MODAL METHODS ==========

  openRegisterModal(): void {
    this.editing_register.set(null);
    this.register_form.reset({
      name: '',
      code: '',
      description: '',
      default_opening_amount: 0,
      location_id: null,
    });
    this.show_register_modal.set(true);
  }

  openEditRegisterModal(register: CashRegister): void {
    this.editing_register.set(register);
    this.register_form.patchValue({
      name: register.name,
      code: register.code,
      description: register.description || '',
      default_opening_amount: register.default_opening_amount || 0,
      location_id: register.location_id ?? null,
    });
    this.show_register_modal.set(true);
  }

  closeRegisterModal(): void {
    this.show_register_modal.set(false);
    this.editing_register.set(null);
  }

  onSaveRegister(): void {
    if (!this.register_form.valid) {
      this.register_form.markAllAsTouched();
      if (this.register_form.get('location_id')?.hasError('required')) {
        this.toast_service.warning(
          'Asigna una bodega a la caja: la tienda usa «Bodega de la caja».',
        );
      }
      return;
    }
    this.is_saving_register.set(true);

    const raw = this.register_form.value as {
      name: string;
      code: string;
      description?: string;
      default_opening_amount?: number;
      location_id?: number | null;
    };

    // Envía location_id solo si el usuario seleccionó explícitamente.
    // undefined/null -> backend lo interpreta como "heredar default_location_id".
    const { location_id, ...rest } = raw;
    const data: Partial<CashRegister> & { location_id?: number } = {
      ...rest,
      ...(location_id != null ? { location_id: Number(location_id) } : {}),
    };
    const editing = this.editing_register();

    const obs$ = editing
      ? this.cash_register_service.updateRegister(editing.id, data)
      : this.cash_register_service.createRegister(data);

    obs$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.is_saving_register.set(false);
        this.closeRegisterModal();
        this.toast_service.success(
          editing
            ? 'Caja actualizada correctamente'
            : 'Caja creada correctamente',
        );
        this.loadRegisters();
      },
      error: (err: any) => {
        this.is_saving_register.set(false);
        const { errorCode, details } = parseApiError(err);
        if (
          !editing &&
          errorCode === 'CASH_REGISTER_CODE_INACTIVE_001' &&
          details?.register_id
        ) {
          this.offerActivation(details.register_id, details.register_name);
          return;
        }
        this.toast_service.error(extractApiErrorMessage(err));
      },
    });
  }

  confirmDeactivateRegister(register: CashRegister): void {
    const open_session = register.sessions?.[0];
    if (open_session) {
      const user = open_session.opened_by_user;
      this.offerSessionClose(
        `La caja "${register.name}" tiene un turno abierto${user ? ` de ${user.first_name} ${user.last_name}` : ''}. Ciérralo antes de desactivarla.`,
        open_session.id,
      );
      return;
    }

    const only_active =
      register.is_active && this.active_registers_count() === 1;
    this.dialog_service
      .confirm({
        title: only_active ? 'Desactivar la única caja activa' : 'Desactivar Caja',
        message: only_active
          ? `"${register.name}" es la única caja activa: nadie podrá abrir turno hasta que actives o crees otra. ¿Quieres desactivarla?`
          : `¿Quieres desactivar la caja "${register.name}"? No podrá usarse hasta que la actives de nuevo; conserva su historial.`,
        confirmText: 'Desactivar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        this.cash_register_service
          .deleteRegister(register.id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.toast_service.success(
                'Caja desactivada. La encuentras con el filtro «Desactivadas».',
              );
              this.loadRegisters();
            },
            error: (err: unknown) => {
              // Alguien abrió turno después de cargar la lista.
              const { errorCode, details, userMessage } = parseApiError(err);
              if (
                errorCode === 'CASH_REGISTER_OPEN_SESSION_001' &&
                details?.session_id
              ) {
                this.loadRegisters();
                this.offerSessionClose(userMessage, details.session_id);
                return;
              }
              this.toast_service.error(extractApiErrorMessage(err));
            },
          });
      });
  }

  activateRegister(register: { id: number; name: string }): void {
    this.cash_register_service
      .updateRegister(register.id, { is_active: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast_service.success(`Caja "${register.name}" activada`);
          // Era la última desactivada: se vuelve a las activas.
          if (!this.registers().some((r) => !r.is_active && r.id !== register.id)) {
            this.wants_inactive.set(false);
          }
          this.loadRegisters();
        },
        error: (err: unknown) => {
          this.toast_service.error(extractApiErrorMessage(err));
        },
      });
  }

  /** El código de la caja nueva es de una desactivada: se ofrece recuperarla. */
  private offerActivation(id: number, name: string): void {
    this.dialog_service
      .confirm({
        title: 'Ese código es de una caja desactivada',
        message: `La caja "${name}" ya usa este código. Puedes activarla, con su historial y su bodega, o volver y escribir otro código.`,
        confirmText: 'Activar caja',
        cancelText: 'Volver',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        this.closeRegisterModal();
        this.activateRegister({ id, name });
      });
  }

  /** Con turno abierto no se desactiva: avisa y ofrece ir a cerrarlo. */
  private offerSessionClose(message: string, session_id: number): void {
    this.dialog_service
      .confirm({
        title: 'La caja tiene un turno abierto',
        message,
        confirmText: 'Ir a cerrarlo',
        cancelText: 'Cancelar',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        this.cash_register_service
          .getSessionDetail(session_id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (session) => {
              if (session.status === 'open') {
                this.onCloseSession(session);
                return;
              }
              this.toast_service.info('Ese turno ya se cerró.');
              this.loadRegisters();
            },
            error: (err: unknown) => {
              this.toast_service.error(extractApiErrorMessage(err));
            },
          });
      });
  }

  getFieldError(fieldName: string): string | undefined {
    const field = this.register_form.get(fieldName);
    if (field && field.errors && field.touched) {
      if (field.errors['required']) return 'Este campo es requerido';
      if (field.errors['maxlength'])
        return `Máximo ${field.errors['maxlength'].requiredLength} caracteres`;
    }
    return undefined;
  }

  // ========== SESSION DETAIL ==========

  onViewDetail(session: CashRegisterSession): void {
    this.selected_session = session;
    this.show_detail_modal.set(true);
  }

  /** Las filas ya cargadas guardan el resumen nuevo, sin volver a pedirlas. */
  onAiSummaryChange(change: { sessionId: number; summary: string }): void {
    const update = (rows: CashRegisterSession[]) =>
      rows.map((row) =>
        row.id === change.sessionId ? { ...row, ai_summary: change.summary } : row,
      );
    this.sessions.update(update);
    this.sessions_in_range.update((rows) => rows && update(rows));
    this.closings.update(update);
  }

  // ========== SESSION CLOSE (QUI-560) ==========

  onCloseSession(session: CashRegisterSession): void {
    this.session_to_close.set(session);
    this.show_close_modal.set(true);
  }

  /**
   * El modal ya cerró la sesión en backend y mostró su propio toast; aquí solo
   * se resincroniza la tabla para que `open_sessions_count` y el estado de la
   * fila reflejen la realidad.
   */
  onSessionClosed(): void {
    this.session_to_close.set(null);
    this.loadSessions();
    this.loadRegisters();
  }

  // ========== HELPERS ==========

  private getStatusLabel(status: string): string {
    const label_map: Record<string, string> = {
      open: 'Abierta',
      closed: 'Cerrada',
      suspended: 'Suspendida',
    };
    return label_map[status] || status;
  }

  private isToday(dateStr?: string): boolean {
    if (!dateStr) return false;
    const date = new Date(dateStr);
    const today = new Date();
    return date.toDateString() === today.toDateString();
  }
}
