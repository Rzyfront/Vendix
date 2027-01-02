import {Component, OnInit, signal, model, inject,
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
  UserCreateModalComponent,
  UserEditModalComponent,
  UserConfigModalComponent} from './components/index';

// Import components from shared
import {
  TableComponent,
  TableColumn,
  TableAction,
  DialogService,
  ToastService,
  StatsComponent,
  ListSearchBarComponent,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  EmptyStateComponent,
  PaginationComponent,
  FilterConfig,
  FilterValues,
  DropdownAction} from '../../../../shared/components/index';
import {
  ReactiveFormsModule,
  FormBuilder,
  FormGroup} from '@angular/forms';
import { initialPageSize, panelHour } from '../../../../shared/utils/panel-reading.util';

interface StatItem {
  title: string;
  value: number;
  smallText: string;
  iconName: string;
  iconBgColor: string;
  iconColor: string;
}

@Component({
  selector: 'app-users',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    UserCreateModalComponent,
    UserEditModalComponent,
    UserConfigModalComponent,
    EmptyStateComponent,
    ResponsiveDataViewComponent,
    ListSearchBarComponent,
    StatsComponent,
    PaginationComponent,
],
  templateUrl: './users.component.html',
  styleUrls: ['./users.component.css']})
export class UsersComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private usersService = inject(UsersService);
  private fb = inject(FormBuilder);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);

  readonly users = signal<User[]>([]);
  readonly userStats = signal<UserStats | null>(null);
  readonly statsItems = signal<StatItem[]>([]);
  readonly isLoading = signal(false);
  readonly currentUser = signal<User | null>(null);
  readonly showCreateModal = model<boolean>(false);
  readonly showEditModal = model<boolean>(false);
  readonly showConfigModal = model<boolean>(false);
  readonly userForConfig = signal<User | null>(null);
  readonly userToDelete = signal<User | null>(null);
  readonly showDeleteModal = signal(false);
  readonly viewMode = signal<'table' | 'cards'>('table');
  private readonly searchSubject$ = new Subject<string>(); // LEGÍTIMO — debounceTime+distinctUntilChanged search stream
// Form for filters
  filterForm: FormGroup;

  // Table configuration
  tableColumns: TableColumn[] = [
    {
      key: 'first_name',
      label: 'Nombre',
      sortable: true,
      width: '120px',
      priority: 1},
    {
      key: 'last_name',
      label: 'Apellido',
      sortable: true,
      width: '120px',
      priority: 1},
    {
      key: 'username',
      label: 'Usuario',
      sortable: true,
      width: '140px',
      priority: 2},
    {
      key: 'email',
      label: 'Email',
      sortable: true,
      width: '180px',
      priority: 2},
    {
      key: 'state',
      label: 'Estado',
      sortable: true,
      width: '100px',
      align: 'center',
      badge: true,
      priority: 1,
      badgeConfig: {
        type: 'status',
        size: 'sm'},
      transform: (value: UserState) => this.getStateDisplay(value).text},
    {
      key: 'app',
      label: 'Aplicación',
      sortable: false,
      width: '120px',
      defaultValue: 'N/A',
      priority: 3},
    {
      key: 'last_login',
      label: 'Último Acceso',
      sortable: true,
      width: '140px',
      priority: 3,
      transform: (value: string) => (value ? this.formatDate(value) : 'Nunca')},
    {
      key: 'created_at',
      label: 'Fecha Creación',
      sortable: true,
      width: '140px',
      priority: 3,
      transform: (value: string) => this.formatDate(value)},
    {
      key: 'created_at',
      label: 'Fecha Creación',
      sortable: true,
      width: '140px',
      priority: 3,
      transform: (value: string) => this.formatDate(value)},
  ];

  // Card configuration for mobile
  cardConfig: ItemListCardConfig = {
    titleKey: 'first_name',
    titleTransform: (item: User) => `${item.first_name} ${item.last_name}`,
    subtitleKey: 'email',
    badgeKey: 'state',
    badgeConfig: {
      type: 'status',
      size: 'sm'},
    badgeTransform: (value: UserState) => this.getStateDisplay(value).text,
    detailKeys: [
      { key: 'username', label: 'Usuario', icon: 'user' },
      { key: 'app', label: 'App', icon: 'grid' },
      {
        key: 'created_at',
        label: 'Fecha',
        transform: (v) => this.formatDate(v)},
    ]};

  tableActions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'edit',
      opensDetail: true,
      action: (user: User) => this.editUser(user),
      variant: 'info'},
    {
      label: 'Eliminar',
      icon: 'trash-2',
      action: (user: User) => this.confirmDelete(user),
      variant: 'danger'},
  ];

  // Pagination
  readonly pagination = signal({
    page: 1,
    limit: initialPageSize(10),
    total: 0,
    totalPages: 0});

  // Filter states
  userStates = [
    { value: '', label: 'Todos los estados' },
    { value: UserState.ACTIVE, label: 'Activo' },
    { value: UserState.INACTIVE, label: 'Inactivo' },
    {
      value: UserState.PENDING_VERIFICATION,
      label: 'Pendiente de Verificación'},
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
  ];

  filterValues: FilterValues = {};

  dropdownActions: DropdownAction[] = [
    { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    {
      label: 'Nuevo Usuario',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
  ];

  constructor() {
    this.filterForm = this.fb.group({
      search: [''],
      state: ['']});

    // Setup search debounce
    this.searchSubject$
      .pipe(debounceTime(300), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe((searchTerm: string) => {
        this.filterForm.patchValue(
          { search: searchTerm },
          { emitEvent: false },
        );
        this.pagination.update((p) => ({ ...p, page: 1 }));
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
        this.pagination.update((p) => ({ ...p, page: 1 }));
        this.loadUsers();
      });
  }
loadUsers(): void {
    this.isLoading.set(true);
    const filters = this.filterForm.value;
    const pag = this.pagination();
    const query: UserQueryDto = {
      page: pag.page,
      limit: pag.limit,
      search: filters.search || undefined,
      state: filters.state || undefined};

    this.usersService
      .getUsers(query)
      .subscribe({
        next: (response: PaginatedUsersResponse) => {
          this.users.set(response.data || []);

          // Validar que response.pagination exista y tenga las propiedades esperadas
          if (response.pagination) {
            this.pagination.set({
              page: response.pagination.page || 1,
              limit: response.pagination.limit || 10,
              total: response.pagination.total || 0,
              totalPages: response.pagination.total_pages || 0});
          } else {
            // Si no hay paginación, mantener valores por defecto
            this.pagination.set({
              page: 1,
              limit: initialPageSize(10),
              total: this.users().length,
              totalPages: 1});
          }
        },
        error: (error) => {
          console.error('Error loading organization users:', error);
          this.users.set([]); // Limpiar usuarios en caso de error
          // Resetear paginación a valores seguros
          this.pagination.set({
            page: 1,
            limit: initialPageSize(10),
            total: 0,
            totalPages: 0});
          // Handle error - show toast or notification
        }})
      .add(() => {
        this.isLoading.set(false); // Asegurar que el estado de carga se resetee
      });
  }

  loadUserStats(): void {
    const filters = this.filterForm.value;
    // Pass current filters to stats if needed, or empty for global
    // Typically stats on dashboard are global or filtered?
    // The backend endpoint accepts filters.
    // Let's pass the same filters as the list for consistency, or maybe just global?
    // Given the UI is "Stats Cards", usually they reflect the current filter context ONLY IF explicitly desired.
    // However, usually "Total Users" card should show TOTAL users, not "Total Users matching search 'bob'".
    // But "Active Users" card matching search 'bob' might be weird.
    // Standard pattern: Dashboard stats are often global or time-range filtered.
    // Let's pass empty object for global stats as per typical requirement, or pass current filters if user wants "filtered stats".
    // The prompt says "que los stats funcionen". Local calculation *was* doing filtered stats (on the current page!! which was wrong).
    // Let's default to global stats for now as that's safer for "Total Users".

    this.usersService.getUsersStats().subscribe({
      next: (stats) => {
        this.userStats.set(stats);
        this.updateStatsItems();
      },
      error: (err) => console.error('Error loading user stats', err)});
  }

  private updateStatsItems(): void {
    const s = this.userStats() || {
      total_usuarios: 0,
      activos: 0,
      pendientes: 0,
      con_2fa: 0,
      inactivos: 0,
      suspendidos: 0,
      email_verificado: 0,
      archivados: 0};
    const total = s.total_usuarios || 0;

    this.statsItems.set([
      {
        title: 'Total Usuarios',
        value: total,
        smallText: 'en la organización',
        iconName: 'users',
        iconBgColor: 'bg-primary/10',
        iconColor: 'text-primary'},
      {
        title: 'Activos',
        value: s.activos || 0,
        smallText: `${this.calculatePercentage(s.activos || 0, total)}% del total`,
        iconName: 'check-circle',
        iconBgColor: 'bg-green-100',
        iconColor: 'text-green-600'},
      {
        title: 'Pendientes',
        value: s.pendientes || 0,
        smallText: `${this.calculatePercentage(s.pendientes || 0, total)}% del total`,
        iconName: 'clock',
        iconBgColor: 'bg-yellow-100',
        iconColor: 'text-yellow-600'},
      {
        title: 'Con 2FA',
        value: s.con_2fa || 0,
        smallText: `${this.calculatePercentage(s.con_2fa || 0, total)}% del total`,
        iconName: 'shield',
        iconBgColor: 'bg-purple-100',
        iconColor: 'text-purple-600'},
      {
        title: 'Inactivos',
        value: s.inactivos || 0,
        smallText: `${this.calculatePercentage(s.inactivos || 0, total)}% del total`,
        iconName: 'user-x',
        iconBgColor: 'bg-gray-100',
        iconColor: 'text-gray-600'},
      {
        title: 'Suspendidos',
        value: s.suspendidos || 0,
        smallText: `${this.calculatePercentage(s.suspendidos || 0, total)}% del total`,
        iconName: 'alert-triangle',
        iconBgColor: 'bg-red-100',
        iconColor: 'text-red-600'},
      {
        title: 'Email Verificado',
        value: s.email_verificado || 0,
        smallText: `${this.calculatePercentage(s.email_verificado || 0, total)}% del total`,
        iconName: 'mail-check',
        iconBgColor: 'bg-emerald-100',
        iconColor: 'text-emerald-600'},
      {
        title: 'Archivados',
        value: s.archivados || 0,
        smallText: `${this.calculatePercentage(s.archivados || 0, total)}% del total`,
        iconName: 'archive',
        iconBgColor: 'bg-red-100',
        iconColor: 'text-red-600'},
    ]);
  }

  private calculatePercentage(part: number, total: number): number {
    if (total === 0) return 0;
    return Math.round((part / total) * 100);
  }

  onSearchChange(searchTerm: string): void {
    this.searchSubject$.next(searchTerm);
  }

  onPageChange(page: number): void {
    this.pagination.update((p) => ({ ...p, page }));
    this.loadUsers();
  }

  onSortChange(column: string, direction: 'asc' | 'desc' | null): void {
    // Sorting implementation pending - add sort params to API call
    this.loadUsers();
  }

  refreshUsers(): void {
    this.loadUsers();
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues = { ...values };
    this.filterForm.patchValue({
      state: (values['state'] as string) || '',
    });
  }

  clearFilters(): void {
    this.filterValues = {};
    this.filterForm.patchValue({ state: '' });
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'refresh':
        this.refreshUsers();
        break;
      case 'create':
        this.createUser();
        break;
    }
  }

  createUser(): void {
    this.showCreateModal.set(true);
  }

  onUserCreated(): void {
    this.showCreateModal.set(false);
    this.loadUsers();
    this.loadUserStats();
  }

  editUser(user: User): void {
    this.currentUser.set(user);
    this.showEditModal.set(true);
  }

  onUserUpdated(): void {
    this.showEditModal.set(false);
    this.currentUser.set(null);
    this.loadUsers();
    this.loadUserStats();
  }

  configUser(user: User): void {
    this.userForConfig.set(user);
    this.showConfigModal.set(true);
  }

  onUserConfigured(): void {
    this.showConfigModal.set(false);
    this.userForConfig.set(null);
    this.loadUsers();
    this.loadUserStats();
  }

  confirmDelete(user: User): void {
    this.userToDelete.set(user);
    this.dialogService
      .confirm({
        title: 'Eliminar Usuario',
        message: `¿Estás seguro de que deseas eliminar al usuario "${user.first_name} ${user.last_name}"? Esta acción no se puede deshacer.`,
        confirmText: 'Eliminar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger'})
      .then((confirmed) => {
        if (confirmed) {
          this.deleteUser();
        }
      });
  }

  deleteUser(): void {
    if (!this.userToDelete()) return;

    this.usersService.deleteUser(this.userToDelete()!.id).subscribe({
      next: () => {
        this.userToDelete.set(null);
        this.loadUsers();
        this.loadUserStats();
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
        confirmVariant: 'danger'})
      .then((confirmed) => {
        if (confirmed) {
          if (action === 'archive') {
            this.usersService.archiveUser(user.id).subscribe({
              next: () => {
                this.loadUsers();
                this.loadUserStats();
                this.toastService.success('Usuario archivado exitosamente');
              },
              error: (error) => {
                console.error('Error archiving user:', error);
                this.toastService.error('Error al archivar el usuario');
              }});
          } else {
            this.usersService.reactivateUser(user.id).subscribe({
              next: () => {
                this.loadUsers();
                this.loadUserStats();
                this.toastService.success('Usuario reactivado exitosamente');
              },
              error: (error) => {
                console.error('Error reactivating user:', error);
                this.toastService.error('Error al reactivar el usuario');
              }});
          }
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

  formatDate(dateString: string): string {
    const date = new Date(dateString);
    return date.toLocaleDateString('es-ES', panelHour({
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'}));
  }

  getRelativeTime(dateString: string): string {
    const date = new Date(dateString);
    const now = new Date();
    const diffInMs = now.getTime() - date.getTime();
    const diffInHours = Math.floor(diffInMs / (1000 * 60 * 60));

    if (diffInHours < 1) {
      const diffInMinutes = Math.floor(diffInMs / (1000 * 60));
      return `Hace ${diffInMinutes} minuto${diffInMinutes !== 1 ? 's' : ''}`;
    } else if (diffInHours < 24) {
      return `Hace ${diffInHours} hora${diffInHours !== 1 ? 's' : ''}`;
    } else if (diffInHours < 48) {
      return 'Ayer';
    } else {
      return this.formatDate(dateString);
    }
  }

  getEmptyStateTitle(): string {
    const filters = this.filterForm.value;
    if (filters.search || filters.state) {
      return 'No users match your filters';
    }
    return 'No users found';
  }

  getEmptyStateDescription(): string {
    const filters = this.filterForm.value;
    if (filters.search || filters.state) {
      return 'Try adjusting your search terms or filters';
    }
    return 'Get started by creating your first user.';
  }

  toggleViewMode(): void {
    this.viewMode.set(this.viewMode() === 'table' ? 'cards' : 'table');
  }
}
