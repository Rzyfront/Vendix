import {
  Component,
  DestroyRef,
  inject,
  input,
  signal,
  computed,
} from '@angular/core';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { finalize, forkJoin } from 'rxjs';
import { ReservationsService } from '../../services/reservations.service';
import { AvailableProviderUser, BulkProviderServicesResult, ServiceProvider } from '../../interfaces/reservation.interface';
import {
  IconComponent,
  ToastService,
  StickyHeaderComponent,
  CardComponent,
  ListSearchBarComponent,
  InputsearchComponent,
  ButtonComponent,
  ToggleComponent,
  BadgeComponent,
  SelectorComponent,
  ResponsiveDataViewComponent,
  ModalComponent,
  ScrollableTabsComponent,
  EmptyStateComponent,
} from '../../../../../../shared/components';
import type {
  TableColumn,
  TableAction,
  ItemListCardConfig,
  StickyHeaderActionButton,
} from '../../../../../../shared/components';
import { windowMinutes } from '../../../../../../shared/utils/schedule-window.util';
import { WeeklyScheduleEditorComponent } from './weekly-schedule-editor/weekly-schedule-editor.component';
import { ExceptionsManagerComponent } from './exceptions-manager/exceptions-manager.component';
import {
  ServiceStationsService,
  ServiceStation,
} from '../service-stations/service-stations.service';
import {
  providerDisplayName,
  providerSubtitle,
} from '../../../../../../shared/utils/provider-display-name';
import type { SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { ProviderNamePipe } from '../../../../../../shared/pipes/provider-name/provider-name.pipe';
import { STATION_TYPES_META } from '../service-stations/service-stations-page.component';
import { agendaUrl } from '../../../scheduling/scheduling-tabs';

interface BookableService {
  id: number;
  name: string;
  base_price?: number;
  service_duration_minutes?: number;
}

@Component({
  selector: 'app-schedule-management',
  standalone: true,
  imports: [
    FormsModule,
    IconComponent,
    StickyHeaderComponent,
    CardComponent,
    ListSearchBarComponent,
    InputsearchComponent,
    ButtonComponent,
    ToggleComponent,
    BadgeComponent,
    ModalComponent,
    SelectorComponent,
    ResponsiveDataViewComponent,
    ScrollableTabsComponent,
    EmptyStateComponent,
    RouterLink,
    WeeklyScheduleEditorComponent,
    ExceptionsManagerComponent,
    DecimalPipe,
    ProviderNamePipe,
  ],
  templateUrl: './schedule-management.component.html',
  styleUrls: ['./schedule-management.component.scss'],
})
export class ScheduleManagementComponent {
  /** Montada en Agenda → Configuración: sin cabecera propia (agenda-unificada F1). */
  readonly embedded = input(false);
  private reservationsService = inject(ReservationsService);
  private stationsService = inject(ServiceStationsService);
  private toastService = inject(ToastService);
  private router = inject(Router);
  private destroyRef = inject(DestroyRef);
  /** Estaciones solo existen en tiendas de servicio (el backend responde 403 al resto). */
  readonly hasStations = inject(AuthFacade).isServiceIndustry;

  // Detail modal
  isDetailModalOpen = signal(false);
  activeTab = signal('services');

  // Data
  providers = signal<ServiceProvider[]>([]);
  selectedProvider = signal<ServiceProvider | null>(null);
  allServices = signal<BookableService[]>([]);
  loading = signal(true);

  // Search
  searchQuery = signal('');
  filteredProviders = computed(() => {
    const query = this.searchQuery().toLowerCase();
    if (!query) return this.providers();
    return this.providers().filter(
      (p) =>
        (p.display_name || '').toLowerCase().includes(query) ||
        providerDisplayName(p).toLowerCase().includes(query) ||
        (p.user?.email || '').toLowerCase().includes(query),
    );
  });

  // Add provider flow
  showAddForm = signal(false);
  availableUsers = signal<AvailableProviderUser[]>([]);
  selectedUserId = signal<string | number | null>(null);
  addingProvider = signal(false);

  userOptions = computed(() =>
    this.availableUsers().map((u) => {
      const name = `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim();
      return {
        value: u.id,
        label: [name, u.email].filter(Boolean).join(' — ') || `Usuario #${u.id}`,
      };
    }),
  );

  // Service management
  managingServices = signal(false);
  savingServices = signal(false);
  serviceSearchQuery = signal('');
  filteredServices = computed(() => {
    const query = this.serviceSearchQuery().toLowerCase();
    const all = this.allServices();
    if (!query) return all;
    return all.filter(s => (s.name || '').toLowerCase().includes(query));
  });

  /** QUI-1425: "Seleccionar todos" works on the services shown (search filter included). */
  private readonly visibleAssignedCount = computed(() => {
    const assigned = new Set((this.selectedProvider()?.services ?? []).map((s) => s.product_id));
    return this.filteredServices().filter((s) => assigned.has(s.id)).length;
  });
  readonly allVisibleServicesAssigned = computed(
    () => this.filteredServices().length > 0 && this.visibleAssignedCount() === this.filteredServices().length,
  );
  readonly someVisibleServicesAssigned = computed(
    () => this.visibleAssignedCount() > 0 && !this.allVisibleServicesAssigned(),
  );

  // Station management
  allStations = signal<ServiceStation[]>([]);
  stationSearchQuery = signal('');
  assignedStationIds = signal<number[]>([]);
  loadingStations = signal(false);
  togglingStationId = signal<number | null>(null);

  filteredStations = computed(() => {
    const query = this.stationSearchQuery().toLowerCase().trim();
    const all = this.allStations();
    if (!query) return all;
    return all.filter((st) => {
      const nameMatch = (st.name || '').toLowerCase().includes(query);
      const meta = st.station_type ? STATION_TYPES_META[st.station_type] : null;
      const typeMatch = meta
        ? meta.label.toLowerCase().includes(query) ||
          meta.singularLabel.toLowerCase().includes(query)
        : false;
      return nameMatch || typeMatch;
    });
  });

  assignedStationCount = computed(() => this.assignedStationIds().length);

  // S10: preferred station of the selected provider (0 = none)
  readonly NO_DEFAULT_STATION = 0;
  savingDefaultStation = signal(false);
  defaultStationValue = computed(() => this.selectedProvider()?.default_station_id ?? this.NO_DEFAULT_STATION);
  defaultStationOptions = computed<SelectorOption[]>(() => [
    { value: this.NO_DEFAULT_STATION, label: 'Sin estación asignada' },
    ...this.allStations()
      .filter((station) => this.assignedStationIds().includes(station.id))
      .map((station) => ({ value: station.id, label: station.name })),
  ]);

  /** Parte 1: the provider works the store hours unless it chose its own schedule. */
  readonly usesStoreHours = computed(() => this.selectedProvider()?.uses_store_hours !== false);
  /**
   * "Own schedule" picked for a provider with no own rows saved yet: it is
   * only a draft (prefilled with the store hours) until the first save, so the
   * provider keeps the store hours and never ends up without availability.
   */
  readonly ownScheduleDraft = signal(false);
  /** The own-schedule option is the one shown (saved, or as an unsaved draft). */
  readonly showsOwnSchedule = computed(() => !this.usesStoreHours() || this.ownScheduleDraft());
  readonly savingScheduleSource = signal(false);
  /** QUI-1168: saving the simultaneous-services switch. */
  readonly savingConcurrentServices = signal(false);
  /** Agenda → Configuración → Horario: where the store hours are edited. */
  readonly storeHoursRoute = '/admin/orders/agenda';
  readonly storeHoursQuery = { tab: 'configuracion', seccion: 'horario' };

  // Live schedule stats (updated in real-time from editor)
  liveWeeklyHours = signal<number | null>(null);
  liveActiveDays = signal<number | null>(null);

  // Display name editing
  editingName = signal(false);
  nameValue = signal('');
  savingName = signal(false);

  // Bio editing
  editingBio = signal(false);
  bioValue = signal('');
  savingBio = signal(false);

  // Modal tabs
  readonly detailTabs = computed(() => [
    { id: 'services', label: 'Servicios', icon: 'layers' },
    ...(this.hasStations() ? [{ id: 'stations', label: 'Estaciones', icon: 'warehouse' }] : []),
    { id: 'schedule', label: 'Horario y ausencias', icon: 'clock' },
  ]);

  // Provider table columns
  providerColumns: TableColumn[] = [
    {
      key: 'display_name',
      label: 'Nombre',
      priority: 0,
      transform: (val: any, item?: any) => val || providerDisplayName(item),
    },
    { key: 'employee.position', label: 'Cargo', priority: 1, transform: (val: any, item?: any) => val || providerSubtitle(item) || 'Sin cargo' },
    {
      key: 'is_active',
      label: 'Estado',
      priority: 0,
      badge: true,
      badgeConfig: {
        type: 'custom',
        colorMap: { true: '#10b981', false: '#9ca3af' },
      },
      transform: (val: any) => (val ? 'Activo' : 'Inactivo'),
    },
    {
      key: 'services',
      label: 'Servicios',
      priority: 1,
      transform: (val: any) => {
        if (!val?.length) return 'Sin servicios';
        if (val.length <= 2) return val.map((s: any) => s.product?.name || 'Servicio').join(', ');
        return `${val.length} servicios`;
      },
    },
  ];

  // Provider card config (mobile)
  providerCardConfig: ItemListCardConfig = {
    titleKey: 'display_name',
    titleTransform: (item: any) => providerDisplayName(item),
    subtitleKey: 'employee.position',
    subtitleTransform: (item: any) => providerSubtitle(item) || 'Sin cargo',
    avatarFallbackIcon: 'user',
    avatarShape: 'circle',
    badgeKey: 'is_active',
    badgeConfig: {
      type: 'custom',
      colorMap: { true: '#10b981', false: '#9ca3af' },
    },
    badgeTransform: (v: any) => (v ? 'Activo' : 'Inactivo'),
    detailKeys: [
      {
        key: 'services',
        label: 'Servicios',
        icon: 'layers',
        transform: (v: any) => {
          if (!v?.length) return 'Ninguno';
          if (v.length <= 2) return v.map((s: any) => s.product?.name || 'Servicio').join(', ');
          return `${v.length} servicios`;
        },
      },
      {
        key: 'services',
        label: 'Duración prom.',
        icon: 'clock',
        transform: (v: any) => {
          if (!v?.length) return '—';
          const durations = v
            .map((s: any) => s.product?.service_duration_minutes)
            .filter((d: any) => d != null);
          if (!durations.length) return '—';
          const avg = Math.round(
            durations.reduce((a: number, b: number) => a + b, 0) / durations.length,
          );
          return `${avg} min`;
        },
      },
    ],
    footerKey: 'services',
    footerLabel: 'Servicios asignados',
    footerStyle: 'prominent',
    footerTransform: (val: any) => (val?.length ? `${val.length}` : '0'),
  };

  // Provider row actions
  providerActions: TableAction[] = [
    {
      label: 'Configurar',
      icon: 'settings',
      variant: 'info',
      action: (item: any) => this.selectProvider(item),
    },
    {
      label: ((item: any) => (item.is_active ? 'Desactivar' : 'Activar')) as any,
      icon: ((item: any) => (item.is_active ? 'toggle-right' : 'toggle-left')) as any,
      variant: (item: any) => (item.is_active ? 'success' : 'danger'),
      action: (item: any) => this.toggleActive(item),
    },
  ];

  constructor() {
    this.loadProviders();
  }

  goBack(): void {
    this.router.navigateByUrl(agendaUrl('configuracion'));
  }

  closeDetailModal(): void {
    this.isDetailModalOpen.set(false);
    this.selectedProvider.set(null);
    this.ownScheduleDraft.set(false);
    this.activeTab.set('services');
    // The search box is recreated empty: a leftover filter would hide services.
    this.serviceSearchQuery.set('');
    this.liveWeeklyHours.set(null);
    this.liveActiveDays.set(null);
    this.assignedStationIds.set([]);
    this.stationSearchQuery.set('');
  }

  loadProviders(): void {
    this.loading.set(true);
    this.loadAllStations();
    forkJoin([
      this.reservationsService.getProviders(),
      this.reservationsService.getBookableServices(),
    ])
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loading.set(false)),
      )
      .subscribe({
        next: ([providers, services]) => {
          this.providers.set(providers);
          this.allServices.set(services || []);
        },
        error: () => this.toastService.error('Error al cargar proveedores'),
      });
  }

  selectProvider(provider: ServiceProvider): void {
    this.ownScheduleDraft.set(false);
    this.managingServices.set(false);
    this.editingBio.set(false);
    this.activeTab.set('services');
    this.stationSearchQuery.set('');
    this.isDetailModalOpen.set(true);
    this.loadProviderStations(provider.id);
    if (this.allStations().length === 0) {
      this.loadAllStations();
    }
    this.reservationsService
      .getProvider(provider.id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loading.set(false)),
      )
      .subscribe({
        next: (full) => {
          this.selectedProvider.set(full);
          const list = this.providers().map((p) => (p.id === full.id ? full : p));
          this.providers.set(list);
        },
        error: () => {
          this.selectedProvider.set(provider);
        },
      });
  }

  startAddProvider(): void {
    this.showAddForm.set(true);
    this.selectedUserId.set(null);
    this.reservationsService
      .getAvailableUsers()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (users) => this.availableUsers.set(users),
        error: () => this.toastService.error('Error al cargar usuarios disponibles'),
      });
  }

  cancelAddProvider(): void {
    this.showAddForm.set(false);
    this.selectedUserId.set(null);
  }

  addProvider(): void {
    const userId = Number(this.selectedUserId());
    if (!userId) {
      this.toastService.error('Selecciona un usuario');
      return;
    }

    const user = this.availableUsers().find((u) => u.id === userId);
    const displayName = user
      ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() || undefined
      : undefined;

    this.addingProvider.set(true);
    this.reservationsService
      .createProvider({ user_id: userId, display_name: displayName })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.addingProvider.set(false)),
      )
      .subscribe({
        next: (provider) => {
          this.toastService.success('Proveedor creado exitosamente');
          this.showAddForm.set(false);
          this.selectedUserId.set(null);
          this.loadProviders();
          this.selectProvider(provider);
        },
        error: () => this.toastService.error('Error al crear proveedor'),
      });
  }

  toggleActive(provider: ServiceProvider): void {
    this.reservationsService
      .updateProvider(provider.id, { is_active: !provider.is_active })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          const currentSelected = this.selectedProvider();
          if (currentSelected?.id === updated.id) {
            this.selectedProvider.set({ ...currentSelected, ...updated });
          }
          const list = this.providers().map((p) =>
            p.id === updated.id ? { ...p, ...updated } : p,
          );
          this.providers.set(list);
          this.toastService.success(
            updated.is_active ? 'Proveedor activado' : 'Proveedor desactivado',
          );
        },
        error: () => this.toastService.error('Error al actualizar proveedor'),
      });
  }

  toggleServiceAssignment(productId: number, assign: boolean): void {
    const provider = this.selectedProvider();
    if (!provider) return;

    const obs$ = assign
      ? this.reservationsService.assignServiceToProvider(provider.id, productId)
      : this.reservationsService.removeServiceFromProvider(provider.id, productId);

    obs$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.reservationsService
          .getProvider(provider.id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (full) => {
              this.selectedProvider.set(full);
              const list = this.providers().map((p) =>
                p.id === full.id ? full : p,
              );
              this.providers.set(list);
            },
          });
      },
      error: () =>
        this.toastService.error('Error al actualizar asignación de servicio'),
    });
  }

  /**
   * QUI-1425: assigns every visible service, or removes them when all are
   * already assigned. The checkbox only reflects saved data, so its own
   * toggle is cancelled and it repaints when the answer arrives.
   */
  toggleAllVisibleServices(event: Event): void {
    event.preventDefault();
    const provider = this.selectedProvider();
    if (!provider || this.savingServices()) return;

    const assign = !this.allVisibleServicesAssigned();
    const productIds = this.filteredServices()
      .map((s) => s.id)
      .filter((id) => this.isServiceAssigned(id) !== assign);
    if (productIds.length === 0) return;

    this.savingServices.set(true);
    this.reservationsService
      .bulkUpdateProviderServices(provider.id, assign ? 'assign' : 'remove', productIds)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.savingServices.set(false)),
      )
      .subscribe({
        next: (result) => {
          const patch = (p: ServiceProvider): ServiceProvider =>
            p.id === provider.id ? { ...p, services: result.services } : p;
          this.selectedProvider.update((p) => (p ? patch(p) : p));
          this.providers.update((list) => list.map(patch));
          this.notifyBulkServices(assign, result);
        },
        error: (err) =>
          this.toastService.error(
            extractApiErrorMessage(err) || 'Error al actualizar los servicios del proveedor',
          ),
      });
  }

  /** One single notice for the whole action, naming the services that failed. */
  private notifyBulkServices(assign: boolean, result: BulkProviderServicesResult): void {
    const done = result.successful;
    const summary =
      done === 1
        ? `1 servicio ${assign ? 'asignado' : 'quitado'}`
        : `${done} servicios ${assign ? 'asignados' : 'quitados'}`;
    if (result.failed === 0) {
      this.toastService.success(summary);
      return;
    }
    const names = result.results
      .filter((row) => row.status === 'error')
      .map((row) => this.allServices().find((s) => s.id === row.product_id)?.name || `Servicio #${row.product_id}`)
      .join(', ');
    this.toastService.warning(`${summary}. No se ${assign ? 'pudo asignar' : 'pudo quitar'}: ${names}`);
  }

  startEditName(): void {
    const provider = this.selectedProvider();
    if (!provider) return;
    this.nameValue.set(providerDisplayName(provider));
    this.editingName.set(true);
  }

  cancelEditName(): void {
    this.editingName.set(false);
  }

  saveName(): void {
    const provider = this.selectedProvider();
    const display_name = this.nameValue().trim();
    if (!provider || this.savingName()) return;
    if (!display_name) {
      this.toastService.error('El nombre visible no puede quedar vacío');
      return;
    }

    this.savingName.set(true);
    this.reservationsService
      .updateProvider(provider.id, { display_name })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.savingName.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.selectedProvider.set({ ...provider, ...updated });
          this.providers.set(
            this.providers().map((p) =>
              p.id === updated.id ? { ...p, ...updated } : p,
            ),
          );
          this.editingName.set(false);
          this.toastService.success('Nombre actualizado');
        },
        error: (err) =>
          this.toastService.error(
            extractApiErrorMessage(err) || 'Error al guardar el nombre',
          ),
      });
  }

  startEditBio(): void {
    const provider = this.selectedProvider();
    this.bioValue.set(provider?.bio || '');
    this.editingBio.set(true);
  }

  saveBio(): void {
    const provider = this.selectedProvider();
    if (!provider) return;

    this.savingBio.set(true);
    this.reservationsService
      .updateProvider(provider.id, { bio: this.bioValue() })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.savingBio.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.selectedProvider.set({ ...provider, ...updated });
          const list = this.providers().map((p) =>
            p.id === updated.id ? { ...p, ...updated } : p,
          );
          this.providers.set(list);
          this.editingBio.set(false);
          this.toastService.success('Bio actualizada');
        },
        error: () => this.toastService.error('Error al guardar bio'),
      });
  }

  getInitials(provider: ServiceProvider): string {
    return providerDisplayName(provider)
      .split(' ')
      .filter(Boolean)
      .map((w) => w[0])
      .join('')
      .toUpperCase()
      .slice(0, 2);
  }

  getWeeklyHours(provider: ServiceProvider): number {
    if (!provider.schedules || provider.schedules.length === 0) return 0;
    let totalMinutes = 0;
    for (const s of provider.schedules) {
      if (!s.is_active) continue;
      totalMinutes += windowMinutes(s);
    }
    return Math.round(totalMinutes / 60);
  }

  getServiceCount(provider: ServiceProvider): number {
    return provider.services?.length || 0;
  }

  getActiveDaysCount(provider: ServiceProvider): number {
    if (this.liveActiveDays() !== null) return this.liveActiveDays()!;
    if (!provider.schedules) return 0;
    return provider.schedules.filter(s => s.is_active).length;
  }

  getLiveWeeklyHours(provider: ServiceProvider): number {
    if (this.liveWeeklyHours() !== null) return this.liveWeeklyHours()!;
    return this.getWeeklyHours(provider);
  }

  /**
   * Switches between the store hours and the provider's own schedule. Going
   * back to the store hours keeps the saved own schedule (the API never deletes it).
   */
  setUsesStoreHours(value: boolean): void {
    const provider = this.selectedProvider();
    if (!provider) return;
    if (value && this.ownScheduleDraft()) {
      // Nothing was saved: drop the draft, the provider never left the store hours.
      this.ownScheduleDraft.set(false);
      return;
    }
    if (this.usesStoreHours() === value) return;
    if (!value && provider.has_own_schedule !== true) {
      // Without saved own rows, "own schedule" waits for the first save.
      this.ownScheduleDraft.set(true);
      return;
    }
    this.savingScheduleSource.set(true);
    this.reservationsService
      .updateProvider(provider.id, { uses_store_hours: value })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.savingScheduleSource.set(false)),
      )
      .subscribe({
        next: (updated) => {
          const merged = { ...provider, ...updated, uses_store_hours: value };
          this.selectedProvider.set(merged);
          this.providers.set(this.providers().map((p) => (p.id === merged.id ? merged : p)));
          this.liveActiveDays.set(null);
          this.liveWeeklyHours.set(null);
          this.toastService.success(
            value ? 'Ahora usa el horario de la tienda' : 'Ahora usa su horario propio',
          );
        },
        error: () => this.toastService.error('No se pudo cambiar el horario del proveedor'),
      });
  }

  /**
   * QUI-1168: opt-in — the provider can be booked at the same time in several
   * services (agenda, POS and store), within its schedule and the station capacity.
   */
  setAllowsConcurrentServices(value: boolean): void {
    const provider = this.selectedProvider();
    if (!provider || (provider.allows_concurrent_services === true) === value) return;
    this.savingConcurrentServices.set(true);
    this.reservationsService
      .updateProvider(provider.id, { allows_concurrent_services: value })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.savingConcurrentServices.set(false)),
      )
      .subscribe({
        next: (updated) => {
          const merged = { ...provider, ...updated, allows_concurrent_services: value };
          if (this.selectedProvider()?.id === merged.id) this.selectedProvider.set(merged);
          this.providers.set(this.providers().map((p) => (p.id === merged.id ? merged : p)));
          this.toastService.success(
            value ? 'Ahora puede atender servicios simultáneos' : 'Ya no atiende servicios simultáneos',
          );
        },
        error: () => this.toastService.error('No se pudo actualizar el proveedor'),
      });
  }

  /** The first save of a draft own schedule is what switches the provider (the API sets it). */
  onOwnScheduleSaved(): void {
    const provider = this.selectedProvider();
    if (!provider || !this.ownScheduleDraft()) return;
    const merged = { ...provider, uses_store_hours: false, has_own_schedule: true };
    this.selectedProvider.set(merged);
    this.providers.set(this.providers().map((p) => (p.id === merged.id ? merged : p)));
    this.ownScheduleDraft.set(false);
  }

  onScheduleChanged(stats: { activeDays: number; weeklyHours: number }): void {
    this.liveActiveDays.set(stats.activeDays);
    this.liveWeeklyHours.set(stats.weeklyHours);
  }

  isServiceAssigned(productId: number): boolean {
    const provider = this.selectedProvider();
    if (!provider?.services) return false;
    return provider.services.some((s) => s.product_id === productId);
  }

  getProviderSubtitle(provider: ServiceProvider): string {
    return providerSubtitle(provider);
  }

  getProviderDisplayName(provider: ServiceProvider): string {
    return providerDisplayName(provider);
  }

  // --- Stations Management ---

  loadAllStations(): void {
    if (!this.hasStations()) return;
    this.stationsService
      .list(1, 100)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.allStations.set(res.data || []);
        },
        error: () => {
          // Non-blocking fallback
        },
      });
  }

  loadProviderStations(providerId: number): void {
    if (!this.hasStations()) {
      this.assignedStationIds.set([]);
      return;
    }
    this.loadingStations.set(true);
    this.reservationsService
      .getProviderStations(providerId)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loadingStations.set(false)),
      )
      .subscribe({
        next: (ids) => {
          this.assignedStationIds.set(ids || []);
        },
        error: () => {
          this.toastService.error('Error al cargar estaciones del personal');
        },
      });
  }

  setDefaultStation(value: string | number | null): void {
    const provider = this.selectedProvider();
    if (!provider) return;
    const stationId = Number(value) || null;
    if ((provider.default_station_id ?? null) === stationId) return;

    this.savingDefaultStation.set(true);
    this.reservationsService
      .updateProvider(provider.id, { default_station_id: stationId })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.savingDefaultStation.set(false)),
      )
      .subscribe({
        next: (updated) => {
          this.patchProviderDefaultStation(provider.id, updated.default_station_id ?? null);
          this.toastService.success(
            stationId ? 'Estación asignada al personal' : 'Estación asignada quitada',
          );
        },
        error: (err) => this.toastService.error(extractApiErrorMessage(err)),
      });
  }

  /** Mirrors the backend rule: the preferred station disappears with its link. */
  private syncDefaultStation(providerId: number, linkedIds: number[]): void {
    const current = this.selectedProvider()?.default_station_id ?? null;
    if (current !== null && !linkedIds.includes(current)) {
      this.patchProviderDefaultStation(providerId, null);
    }
  }

  private patchProviderDefaultStation(providerId: number, stationId: number | null): void {
    const patch = (p: ServiceProvider): ServiceProvider =>
      p.id === providerId ? { ...p, default_station_id: stationId } : p;
    const selected = this.selectedProvider();
    if (selected) this.selectedProvider.set(patch(selected));
    this.providers.set(this.providers().map(patch));
  }

  isStationAssigned(stationId: number): boolean {
    return this.assignedStationIds().includes(stationId);
  }

  toggleStationAssignment(stationId: number, assign: boolean): void {
    const provider = this.selectedProvider();
    if (!provider) return;

    this.togglingStationId.set(stationId);
    const current = this.assignedStationIds();
    const next = assign
      ? [...current, stationId]
      : current.filter((id) => id !== stationId);
    this.assignedStationIds.set(next);

    const obs$ = assign
      ? this.reservationsService.assignStationToProvider(provider.id, stationId)
      : this.reservationsService.removeStationFromProvider(provider.id, stationId);

    obs$
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.togglingStationId.set(null)),
      )
      .subscribe({
        next: () => {
          this.syncDefaultStation(provider.id, next);
          this.toastService.success(
            assign ? 'Estación vinculada al personal' : 'Estación desvinculada',
          );
        },
        error: () => {
          this.assignedStationIds.set(current);
          this.toastService.error('Error al actualizar asignación de estación');
        },
      });
  }

  toggleAllStations(assignAll: boolean): void {
    const provider = this.selectedProvider();
    if (!provider) return;

    const targetIds = assignAll ? this.allStations().map((s) => s.id) : [];

    this.loadingStations.set(true);
    this.reservationsService
      .setProviderStations(provider.id, targetIds)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loadingStations.set(false)),
      )
      .subscribe({
        next: (ids) => {
          this.assignedStationIds.set(ids);
          this.syncDefaultStation(provider.id, ids);
          this.toastService.success(
            assignAll
              ? 'Todas las estaciones asignadas'
              : 'Todas las estaciones desvinculadas',
          );
        },
        error: () => this.toastService.error('Error al actualizar estaciones'),
      });
  }

  getStationIcon(type?: string): string {
    if (!type) return 'warehouse';
    return (
      STATION_TYPES_META[type as keyof typeof STATION_TYPES_META]?.icon ||
      'warehouse'
    );
  }

  getStationTypeLabel(type?: string): string {
    if (!type) return 'General';
    return (
      STATION_TYPES_META[type as keyof typeof STATION_TYPES_META]?.singularLabel ||
      'General'
    );
  }
}

