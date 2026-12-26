import {Component, OnInit, inject, signal, computed,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { debounceTime, distinctUntilChanged, Subject } from 'rxjs';
import {
  User,
  UserQueryDto,
  UserStats,
  UserState,
  PaginatedUsersResponse} from './interfaces/user.interface';
import { UsersService } from './services/users.service';
import {
  UserStatsComponent,
  UserCreateModalComponent,
  UserEditModalComponent,
  UserRolesModalComponent} from './components/index';

// Import components from shared
import {
  TableColumn,
  TableAction,
  ListSearchBarComponent,
  FilterConfig,
  DropdownAction,
  FilterValues,
  DialogService,
  ToastService,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent} from '../../../../shared/components/index';
import {
  FormBuilder,
  FormGroup} from '@angular/forms';
import { initialPageSize, panelHour } from '../../../../shared/utils/panel-reading.util';

@Component({
  selector: 'app-users',
  standalone: true,
  imports: [
    UserStatsComponent,
    UserCreateModalComponent,
    UserEditModalComponent,
    UserRolesModalComponent,
    EmptyStateComponent,
    ResponsiveDataViewComponent,
    ListSearchBarComponent,
    PaginationComponent,
    CardComponent,
  ],
  templateUrl: './users.component.html',
  styleUrls: ['./users.component.css']})
export class UsersComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  // Services
  private usersService = inject(UsersService);
  private fb = inject(FormBuilder);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);

  // State
  readonly users = signal<User[]>([]);
  readonly userStats = signal<UserStats | null>(null);
  readonly isLoading = signal(false);
  currentUser: User | null = null;
  readonly showCreateModal = signal(false);
  readonly showEditModal = signal(false);
  /** QUI-72 — Editor de roles del usuario (dirección usuario → roles). */
  readonly showRolesModal = signal(false);
  readonly currentRolesUser = signal<User | null>(null);

  private searchSubject = new Subject<string>(); // LEGÍTIMO — debounceTime+distinctUntilChanged search stream
// Form for filters
  filterForm: FormGroup = this.fb.group({
    search: [''],
    state: [''],
    organization_id: [''],
    include_non_production: ['']});
  readonly filterValues = signal<FilterValues>({});

  // Table configuration
  tableColumns: TableColumn[] = [
    { key: 'first_name', label: 'Nombre', sortable: true, priority: 1 },
    { key: 'last_name', label: 'Apellido', sortable: true, priority: 3 },
    { key: 'username', label: 'Usuario', sortable: true, priority: 3 },
    { key: 'email', label: 'Email', sortable: true, priority: 2 },
    {
      key: 'state',
      label: 'Estado',
      sortable: true,
      badge: true,
      priority: 1,
      badgeConfig: {
        type: 'status',
        size: 'sm'},
      transform: (value: UserState) => this.getStateDisplay(value).text},
    {
      key: 'created_at',
      label: 'Fecha Creación',
      sortable: true,
      priority: 3,
      transform: (value: string) => this.formatDate(value)},
  ];

  tableActions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'edit',
      action: (user: User) => this.editUser(user),
      variant: 'info'},
    {
      label: 'Roles',
      icon: 'shield',
      action: (user: User) => this.manageRoles(user),
      variant: 'ghost'},
    {
      label: 'Eliminar',
      icon: 'trash-2',
      action: (user: User) => this.confirmDelete(user),
      variant: 'danger'},
  ];

  // Pagination
  pagination = {
    page: 1,
    limit: initialPageSize(10),
    total: 0,
    totalPages: 0};

  // Org mode filter options
  orgModes = [
    { value: '', label: 'Solo Producción' },
    { value: 'all', label: 'Todos los modos' },
  ];

  // Filter states
  userStates = [
    { value: '', label: 'Cualquier estado' },
    { value: UserState.ACTIVE, label: 'Activo' },
    { value: UserState.INACTIVE, label: 'Inactivo' },
    {
      value: UserState.PENDING_VERIFICATION,
      label: 'Pendiente'},
    { value: UserState.SUSPENDED, label: 'Suspendido' },
    { value: UserState.ARCHIVED, label: 'Archivado' },
  ];

  filterConfigs: FilterConfig[] = [
    {
      key: 'state',
      label: 'Estado',
      type: 'select',
      options: this.userStates,
    },
    {
      key: 'include_non_production',
      label: 'Modo',
      type: 'select',
      options: this.orgModes,
      helpText: 'Incluye organizaciones en modo no productivo cuando aplica.',
    },
  ];

  readonly dropdownActions = computed<DropdownAction[]>(() => [
    {
      label: 'Sync Panel UI',
      icon: 'shield-check',
      action: 'sync-panel-ui',
      disabled: this.isLoading(),
    },
    {
      label: 'Refrescar',
      icon: 'refresh-cw',
      action: 'refresh',
      disabled: this.isLoading(),
    },
    {
      label: 'Nuevo Usuario',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
      disabled: this.isLoading(),
    },
  ]);

  // Card configuration for mobile
  cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    titleTransform: (item: User) => `${item.first_name} ${item.last_name}`,
    subtitleKey: 'email',
    badgeKey: 'state',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (value: UserState) => this.getStateDisplay(value).text,
    detailKeys: [
      { key: 'username', label: 'Usuario', icon: 'user' },
      {
        key: 'created_at',
        label: 'Registro',
        transform: (v) => this.formatDate(v)},
    ]};

  constructor() {
    // Setup search debounce
    this.searchSubject
      .pipe(debounceTime(400), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe((searchTerm: string) => {
        this.filterForm.patchValue(
          { search: searchTerm },
          { emitEvent: false },
        );
        this.pagination.page = 1;
        this.loadUsers();
      });
  }

  ngOnInit(): void {
    this.loadUsers();
    this.loadUserStats();

    // Subscribe to form changes
    this.filterForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.pagination.page = 1;
        this.loadUsers();
      });
  }
loadUsers(): void {
    this.isLoading.set(true);
    const filters = this.filterForm.value;
    const query: UserQueryDto = {
      page: this.pagination.page,
      limit: this.pagination.limit,
      search: filters.search || undefined,
      state: filters.state || undefined,
      organization_id: filters.organization_id || undefined,
      include_non_production:
        filters.include_non_production === 'all' ? true : undefined};

    this.usersService
      .getUsers(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: PaginatedUsersResponse) => {
          this.users.set(response.data || []);
          if (response.pagination) {
            this.pagination = {
              page: response.pagination.page || 1,
              limit: response.pagination.limit || 10,
              total: response.pagination.total || 0,
              totalPages: response.pagination.total_pages || 0};
          }
        },
        error: (error) => {
          console.error('Error loading users:', error);
          this.users.set([]);
          this.toastService.error('Error al cargar usuarios');
        }})
      .add(() => {
        this.isLoading.set(false);
      });
  }

  loadUserStats(): void {
    this.usersService
      .getUsersStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stats: UserStats) => {
          this.userStats.set(stats);
        },
        error: (error) => {
          console.error('Error loading user stats:', error);
        }});
  }

  onSearchChange(searchTerm: string): void {
    this.searchSubject.next(searchTerm);
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set({ ...values });
    this.filterForm.patchValue({
      state: (values['state'] as string) || '',
      include_non_production:
        (values['include_non_production'] as string) || '',
    });
  }

  onClearFilters(): void {
    this.filterValues.set({});
    this.filterForm.patchValue({
      state: '',
      include_non_production: '',
    });
  }

  onDropdownAction(action: string): void {
    switch (action) {
      case 'sync-panel-ui':
        this.syncPanelUI();
        break;
      case 'refresh':
        this.refreshUsers();
        break;
      case 'create':
        this.createUser();
        break;
    }
  }

  onPageChange(page: number): void {
    this.pagination.page = page;
    this.loadUsers();
  }

  onSortChange(column: string, direction: 'asc' | 'desc' | null): void {
    // Implementation can be added here if service supports sorting
    this.loadUsers();
  }

  refreshUsers(): void {
    this.loadUsers();
    this.loadUserStats();
  }

  syncPanelUI(): void {
    this.dialogService
      .confirm({
        title: 'Sincronizar Panel UI',
        message:
          '¿Sincronizar las configuraciones de módulos visibles para todos los usuarios admin/owner? Se agregarán los módulos nuevos sin eliminar personalizaciones existentes.',
        confirmText: 'Sincronizar',
        cancelText: 'Cancelar'})
      .then((confirmed: boolean) => {
        if (!confirmed) return;
        this.isLoading.set(true);
        this.usersService.syncPanelUI('merge').subscribe({
          next: (result) => {
            this.isLoading.set(false);
            this.toastService.success(
              `Sincronización completada: ${result.updated} actualizados, ${result.skipped} sin cambios`,
            );
          },
          error: (error) => {
            this.isLoading.set(false);
            console.error('Error syncing panel UI:', error);
            this.toastService.error('Error al sincronizar Panel UI');
          }});
      });
  }

  createUser(): void {
    this.showCreateModal.set(true);
  }

  /**
   * El alta no asigna rol, y el listado solo muestra usuarios de Vendix (con
   * al menos un rol distinto de `customer`). Sin este paso el usuario recién
   * creado quedaría fuera del listado y del selector del rol, sin pantalla
   * desde donde asignárselo. Por eso se abre su editor de roles enseguida.
   */
  onUserCreated(user: User): void {
    this.showCreateModal.set(false);
    this.refreshUsers();
    this.toastService.success(
      'Usuario creado. Asígnale un rol para que aparezca en el listado.',
    );
    this.manageRoles(user);
  }

  editUser(user: User): void {
    this.currentUser = user;
    this.showEditModal.set(true);
  }

  onUserUpdated(): void {
    this.showEditModal.set(false);
    this.currentUser = null;
    this.refreshUsers();
  }

  /**
   * Roles del usuario. Es la dirección inversa de la pestaña "Usuarios" del
   * detalle del rol y comparte con ella el mismo `RolesService`.
   */
  manageRoles(user: User): void {
    this.currentRolesUser.set(user);
    this.showRolesModal.set(true);
  }

  onUserRolesChanged(): void {
    this.refreshUsers();
  }

  confirmDelete(user: User): void {
    this.dialogService
      .confirm({
        title: 'Eliminar Usuario',
        message: `¿Estás seguro de que deseas eliminar al usuario "${user.first_name} ${user.last_name}"? Esta acción no se puede deshacer.`,
        confirmText: 'Eliminar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger'})
      .then((confirmed) => {
        if (confirmed) {
          this.deleteUser(user.id);
        }
      });
  }

  deleteUser(userId: number): void {
    this.usersService.deleteUser(userId).subscribe({
      next: () => {
        this.refreshUsers();
        this.toastService.success('Usuario eliminado exitosamente');
      },
      error: (error) => {
        console.error('Error deleting user:', error);
        this.toastService.error('Error al eliminar el usuario');
      }});
  }

  toggleUserStatus(user: User): void {
    const action = user.state === UserState.ACTIVE ? 'archive' : 'reactivate';
    const actionText = action === 'archive' ? 'archivar' : 'reactivar';

    this.dialogService
      .confirm({
        title: `${action === 'archive' ? 'Archivar' : 'Reactivar'} Usuario`,
        message: `¿Estás seguro de que deseas ${actionText} al usuario "${user.first_name} ${user.last_name}"?`,
        confirmText: action === 'archive' ? 'Archivar' : 'Reactivar',
        cancelText: 'Cancelar',
        confirmVariant: action === 'archive' ? 'danger' : 'primary'})
      .then((confirmed) => {
        if (confirmed) {
          const obs =
            action === 'archive'
              ? this.usersService.archiveUser(user.id)
              : this.usersService.reactivateUser(user.id);

          obs.subscribe({
            next: () => {
              this.refreshUsers();
              this.toastService.success(
                `Usuario ${action === 'archive' ? 'archivado' : 'reactivado'} exitosamente`,
              );
            },
            error: (error) => {
              console.error(`Error ${action} user:`, error);
              this.toastService.error(`Error al ${actionText} el usuario`);
            }});
        }
      });
  }

  getStateDisplay(state: UserState): { text: string; class: string } {
    switch (state) {
      case UserState.ACTIVE:
        return { text: 'Activo', class: 'bg-green-100 text-green-800' };
      case UserState.INACTIVE:
        return { text: 'Inactivo', class: 'bg-gray-100 text-gray-800' };
      case UserState.PENDING_VERIFICATION:
        return { text: 'Pendiente', class: 'bg-yellow-100 text-yellow-800' };
      case UserState.SUSPENDED:
        return { text: 'Suspendido', class: 'bg-orange-100 text-orange-800' };
      case UserState.ARCHIVED:
        return { text: 'Archivado', class: 'bg-red-100 text-red-800' };
      default:
        return { text: 'Desconocido', class: 'bg-gray-100 text-gray-800' };
    }
  }

  formatDate(dateString: string | null | undefined): string {
    if (!dateString) return 'Nunca';
    const date = new Date(dateString);
    return date.toLocaleDateString('es-ES', panelHour({
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'}));
  }

  getEmptyStateTitle(): string {
    const filters = this.filterForm.value;
    if (
      filters.search ||
      filters.state ||
      filters.organization_id ||
      filters.include_non_production
    ) {
      return 'Sin coincidencias';
    }
    return 'No hay usuarios';
  }

  getEmptyStateDescription(): string {
    const filters = this.filterForm.value;
    if (
      filters.search ||
      filters.state ||
      filters.organization_id ||
      filters.include_non_production
    ) {
      return 'Intenta ajustar los filtros de búsqueda';
    }
    return 'Comienza creando el primer usuario del sistema.';
  }
}
