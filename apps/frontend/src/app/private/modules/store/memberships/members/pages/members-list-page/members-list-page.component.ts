import {
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal,
  TemplateRef,
  ViewChild,
} from '@angular/core';
import { Router } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  CardComponent,
  DropdownAction,
  EmptyStateComponent,
  FilterConfig,
  FilterValues,
  ListSearchBarComponent,
  ItemListCardConfig,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../../shared/components/index';
import { IMPORT_MENU_ACTION, injectImportEntry } from '../../../../../../../shared/services/import-entry';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import { ImportModuleNoticeComponent } from '../../../../settings/imports/components/import-module-notice/import-module-notice.component';

import {
  GymMembership,
  GymMembershipStatus,
  GYM_MEMBERSHIP_STATUS_COLORS,
  GYM_MEMBERSHIP_STATUS_LABELS,
} from '../../interfaces';
import {
  MEMBER_COMMIT_CHUNK,
  MemberBulkScannerService,
} from '../../services/member-bulk-scanner.service';
import { CommitMemberRosterDto } from '../../interfaces/member-bulk-scanner.interface';
import { MembershipsService } from '../../services';
import { MemberBulkScannerModalComponent } from '../../components/member-bulk-scanner/member-bulk-scanner-modal.component';
import { MembershipProgressComponent } from '../../components/membership-progress/membership-progress.component';
import { membershipProgress } from '../../utils/membership-progress.util';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlOneOf,
} from '../../../../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';

interface MembersStats {
  total: number;
  active: number;
  pending: number;
  expired: number;
}

/** QUI-1331 — filtros que se conservan al abrir un detalle y volver. */
const LIST_URL: ListUrlConfig = {
  path: '/admin/memberships/members',
  rules: {
    status: urlOneOf(['active', 'pending_payment', 'suspended', 'frozen', 'expired', 'cancelled']),
  },
};

@Component({
  selector: 'app-membership-members-list-page',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    EmptyStateComponent,
    MemberBulkScannerModalComponent,
    MembershipProgressComponent,
    ImportModuleNoticeComponent,
  ],
  templateUrl: './members-list-page.component.html',
})
export class MembershipMembersListPageComponent implements OnInit {
  private readonly membershipsService = inject(MembershipsService);
  private readonly bulkScanner = inject(MemberBulkScannerService);
  /** ia-cargas F2 — members committed so far in a chunked bulk load. */
  readonly bulkCommitProgress = signal<{ done: number; total: number } | null>(
    null,
  );
  private readonly toastService = inject(ToastService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  /** «Importar» (importador); «Carga masiva (IA)» sigue igual (D4, D11). */
  protected readonly importEntry = injectImportEntry('memberships');

  readonly memberships = signal<GymMembership[]>([]);
  readonly stats = signal<MembersStats>({ total: 0, active: 0, pending: 0, expired: 0 });

  private readonly listUrl = inject(ListUrlStateService);
  private readonly restored = this.listUrl.read(LIST_URL);

  readonly filters = signal({ page: this.restored.page, limit: initialPageSize(10) });
  readonly totalItems = signal(0);
  readonly isLoading = signal(false);

  readonly searchTerm = signal(this.restored.search);
  readonly statusFilter = signal<GymMembershipStatus | 'all'>(
    (this.restored.values['status'] as GymMembershipStatus) || 'all',
  );
  /** Drives the bulk-import modal visibility. Server-side permission
   *  (`store:memberships:bulk_import`) is the real gate; we surface the
   *  trigger to any user with `store:memberships:read`. */
  readonly showBulkScanner = signal(false);
  filterValues: FilterValues = this.restored.values;

  readonly totalPages = computed(
    () => Math.ceil(this.totalItems() / this.filters().limit) || 1,
  );

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'active', label: 'Activa' },
        { value: 'pending_payment', label: 'Pago pendiente' },
        { value: 'suspended', label: 'Suspendida' },
        { value: 'frozen', label: 'Congelada' },
        { value: 'expired', label: 'Vencida' },
        { value: 'cancelled', label: 'Cancelada' },
      ],
    },
  ];

  readonly dropdownActions = computed<DropdownAction[]>(() => [
    { label: 'Refrescar', icon: 'refresh-cw', action: 'refresh' },
    {
      label: 'Carga masiva (IA)',
      icon: 'scan-line',
      action: 'bulk_scan',
    },
    {
      label: 'Asignar Membresía',
      icon: 'plus',
      action: 'create',
      variant: 'primary',
    },
    ...(this.importEntry.visible() ? [IMPORT_MENU_ACTION] : []),
  ]);

  @ViewChild('progressTpl', { static: true })
  progressTpl!: TemplateRef<any>;

  readonly tableColumns = computed<TableColumn[]>(() => [
    {
      key: 'customer',
      label: 'Socio',
      sortable: false,
      priority: 1,
      transform: (_: unknown, row: GymMembership) => this.customerName(row),
    },
    {
      key: 'plan',
      label: 'Plan',
      sortable: false,
      priority: 2,
      transform: (_: unknown, row: GymMembership) =>
        row.plan?.name ?? `Plan #${row.plan_id}`,
    },
    {
      key: 'period_end',
      label: 'Vence',
      sortable: true,
      priority: 2,
      transform: (value: string | null) =>
        value ? formatDateOnlyUTC(value) : 'Sin vigencia',
    },
    {
      key: 'progress',
      label: 'Progreso',
      sortable: false,
      priority: 2,
      template: this.progressTpl,
    },
    {
      key: 'status',
      label: 'Estado',
      priority: 1,
      transform: (value: GymMembershipStatus) =>
        GYM_MEMBERSHIP_STATUS_LABELS[value] ?? value,
      badge: true,
      badgeConfig: { type: 'custom', colorMap: GYM_MEMBERSHIP_STATUS_COLORS },
    },
  ]);

  readonly tableActions = computed<TableAction[]>(() => [
    {
      label: 'Ver detalle',
      icon: 'eye',
      variant: 'info',
      action: (item: GymMembership) => this.openDetail(item),
    },
  ]);

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'customer',
    titleTransform: (row: GymMembership) => this.customerName(row),
    subtitleKey: 'plan',
    subtitleTransform: (row: GymMembership) =>
      row.plan?.name ?? `Plan #${row.plan_id}`,
    avatarFallbackIcon: 'user',
    avatarShape: 'circle',
    badgeKey: 'status',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorMap: GYM_MEMBERSHIP_STATUS_COLORS,
    },
    badgeTransform: (val: GymMembershipStatus) =>
      GYM_MEMBERSHIP_STATUS_LABELS[val] ?? val,
    detailKeys: [
      {
        key: 'period_end',
        label: 'Vence',
        icon: 'calendar',
        transform: (v: string | null) =>
          v ? formatDateOnlyUTC(v) : 'Sin vigencia',
      },
      {
        key: 'progress',
        label: 'Progreso',
        icon: 'trending-up',
        progressTransform: (item: GymMembership) => {
          const p = membershipProgress(item.period_start, item.period_end);
          if (!p.hasRange) return null;
          return {
            percent: p.percent,
            label: `${p.elapsedDays}/${p.totalDays} días`,
            color: GYM_MEMBERSHIP_STATUS_COLORS[item.status] ?? '#16a34a',
          };
        },
      },
    ],
  };

  ngOnInit(): void {
    this.loadMemberships();
  }

  private customerName(row: GymMembership): string {
    const c = row.customer;
    if (!c) return `Socio #${row.customer_id}`;
    const name = `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim();
    return name || c.email || `Socio #${row.customer_id}`;
  }

  statusColorForRow(row: GymMembership): string {
    return GYM_MEMBERSHIP_STATUS_COLORS[row.status] ?? '#6b7280';
  }

  loadMemberships(): void {
    this.isLoading.set(true);

    const query: Record<string, unknown> = {
      page: this.filters().page,
      limit: this.filters().limit,
    };
    if (this.statusFilter() !== 'all') query['status'] = this.statusFilter();
    if (this.searchTerm()) query['search'] = this.searchTerm();

    this.membershipsService
      .listPaginated(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const data = response.data ?? [];
          const last = lastPageIfEmptied(data.length, response.meta?.total, this.filters().page, this.filters().limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.memberships.set(data);
          this.totalItems.set(response.meta?.total ?? data.length);
          this.recalculateStats(data);
          this.isLoading.set(false);
        },
        error: (error: unknown) => {
          this.toastService.error(
            typeof error === 'string'
              ? error
              : 'Error al cargar las membresías',
          );
          this.isLoading.set(false);
        },
      });
  }

  private recalculateStats(list: GymMembership[]): void {
    this.stats.set({
      total: this.totalItems(),
      active: list.filter((m) => m.status === 'active').length,
      pending: list.filter((m) => m.status === 'pending_payment').length,
      expired: list.filter((m) => m.status === 'expired').length,
    });
  }

  /** Deja los filtros en la URL y recarga la lista. */
  private saveAndLoad(): void {
    this.listUrl.write(LIST_URL, {
      search: this.searchTerm(),
      page: this.filters().page,
      values: this.filterValues,
    });
    this.loadMemberships();
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues = values;
    const status = (values['status'] as string | undefined) ?? '';
    this.statusFilter.set(
      status ? (status as GymMembershipStatus) : 'all',
    );
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  onSearch(term: string): void {
    this.searchTerm.set(term);
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.statusFilter.set('all');
    this.filterValues = {};
    this.filters.update((f) => ({ ...f, page: 1 }));
    this.saveAndLoad();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.saveAndLoad();
  }

  onActionClick(action: string): void {
    if (action === 'create') this.assignMembership();
    else if (action === 'refresh') this.loadMemberships();
    else if (action === 'bulk_scan') this.showBulkScanner.set(true);
    else if (action === IMPORT_MENU_ACTION.action) this.importEntry.open();
  }

  assignMembership(): void {
    this.router.navigate(['/admin/memberships/members/new']);
  }

  /**
   * Modal emits the validated DTO; we hand it off to the scanner service,
   * surface a toast with the per-row counters, and refresh the list so the
   * new (and reused) memberships appear. The modal stays mounted and self-
   * resets via its own `(close)` listener; we just close on success.
   */
  onBulkCommit(dto: CommitMemberRosterDto): void {
    // ia-cargas F2: a sheet may bring thousands of members; they go in
    // chunks of 100 (the first one creates the new plans, the rest reuse
    // them) and add up on one row of the upload log.
    const total = dto.members.length;
    if (total > MEMBER_COMMIT_CHUNK) {
      this.toastService.info(
        `Cargando ${total} socios por partes; puede tardar unos minutos. No cierres esta página.`,
        'Carga masiva',
        8000,
      );
    }
    this.bulkScanner
      .commitRosterInChunks(dto, (done, count) =>
        this.bulkCommitProgress.set(
          count > MEMBER_COMMIT_CHUNK ? { done, total: count } : null,
        ),
      )
      .then((data) => {
        this.bulkCommitProgress.set(null);
        // Plan creation is atomic per request: if any plan failed, NO member
        // of THAT request was persisted. Earlier chunks may have landed.
        if (data.plan_errors?.length) {
          this.toastService.error(
            data.succeeded
              ? `Se cargaron ${data.succeeded} socios y la carga se detuvo: ${data.plan_errors.length} plan(es) con error. Revisa los planes antes de cargar el resto.`
              : `No se creó nada: ${data.plan_errors.length} plan(es) con error. Corrige los planes e intenta de nuevo.`,
            'Carga masiva',
          );
          if (data.succeeded) this.loadMemberships();
          return;
        }

        const succeeded = data.succeeded ?? 0;
        const failed = data.failed ?? 0;
        const plansCreated = dto.plans.filter(
          (p) => p.status === 'new',
        ).length;

        if (failed === 0) {
          this.toastService.success(
            `Importación completa: ${succeeded} socios creados` +
              (plansCreated ? `, ${plansCreated} planes nuevos.` : '.'),
            'Carga masiva',
          );
        } else {
          this.toastService.warning(
            `Importación parcial: ${succeeded} ok, ${failed} con error. Revisa los detalles.`,
            'Carga masiva',
          );
        }

        this.showBulkScanner.set(false);
        this.loadMemberships();
      })
      .catch((error: unknown) => {
        this.bulkCommitProgress.set(null);
        const message =
          typeof error === 'string'
            ? error
            : error instanceof HttpErrorResponse
              ? parseApiError(error).userMessage
              : error instanceof Error && error.message
                ? error.message
                : 'Error al confirmar la carga masiva';
        this.toastService.error(message);
        // A chunk may have landed before the failure: show what exists.
        this.loadMemberships();
      });
  }

  openDetail(membership: GymMembership): void {
    this.router.navigate(['/admin/memberships/members', membership.id]);
  }

  onRowClick(membership: GymMembership): void {
    this.openDetail(membership);
  }

  get hasFilters(): boolean {
    return this.searchTerm().length > 0 || this.statusFilter() !== 'all';
  }

  getEmptyStateTitle(): string {
    return this.hasFilters
      ? 'Ninguna membresía coincide con la búsqueda o el filtro'
      : 'Aún no tienes socios con membresía';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters
      ? 'Ajusta la búsqueda o el filtro de estado para ver más membresías.'
      : 'Asigna una membresía a un cliente para registrarlo como socio.';
  }
}
