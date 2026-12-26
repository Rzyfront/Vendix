import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { PqrAdminService } from '../../services/pqr-admin.service';
import { Pqr, PqrQuery, PqrStats, PqrType, PqrStatus, PqrPriority } from '../../models/pqr.model';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { StatsComponent } from '../../../../../../shared/components/stats/stats.component';
import {
  CardComponent,
  ResponsiveDataViewComponent,
  ListSearchBarComponent,
  PaginationComponent,
  ToastService,
  TableColumn,
  TableAction,
  ItemListCardConfig,
  FilterConfig,
  DropdownAction,
  FilterValues,
  StickyHeaderTab,
  StickyHeaderActionButton,
} from '../../../../../../shared/components';
import { StickyHeaderComponent } from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ListUrlConfig, ListUrlStateService, lastPageIfEmptied, urlOneOf } from '../../../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

const LIST_URL: ListUrlConfig = {
  path: '/admin/pqrs',
  rules: {
    status: urlOneOf(['NEW', 'OPEN', 'IN_PROGRESS', 'WAITING_RESPONSE', 'RESOLVED', 'CLOSED', 'REOPENED']),
    pqr_type: urlOneOf(['PETITION', 'COMPLAINT', 'CLAIM', 'SUGGESTION']),
    quick: urlOneOf(['overdue', 'pending', 'new']),
  },
};

/**
 * Admin list page for PQRs (Peticiones / Quejas / Reclamos).
 *
 * Uses signals + zoneless for reactive query state. The `effect` re-fetches
 * whenever the query changes (status, type, search, page). The stats card
 * fetches independently on mount and refreshes after every status mutation.
 */
@Component({
  selector: 'app-pqr-list-page',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    ResponsiveDataViewComponent,
    ListSearchBarComponent,
    PaginationComponent,
  ],
  templateUrl: './pqr-list-page.component.html',
  styleUrls: ['./pqr-list-page.component.scss'],
})
export class PqrListPageComponent {
  private destroyRef = inject(DestroyRef);
  private readonly adminService = inject(PqrAdminService);
  private readonly authFacade = inject(AuthFacade);
  private readonly router = inject(Router);
  private readonly toastService = inject(ToastService);
  private readonly listUrl = inject(ListUrlStateService);

  readonly query = signal<PqrQuery>({ page: 1, limit: initialPageSize(20) });
  readonly tickets = signal<Pqr[]>([]);
  readonly stats = signal<PqrStats | null>(null);
  readonly loading = signal(false);
  readonly errorMsg = signal<string | null>(null);
  readonly meta = signal<{ total: number; page: number; limit: number; pages: number } | null>(null);

  // Two-way bound filter inputs (signal mirrors via ngModelChange).
  readonly statusFilter = signal<PqrStatus | ''>('');
  readonly typeFilter = signal<PqrType | ''>('');
  readonly searchInput = signal<string>('');

  readonly totalPages = computed(() => this.meta()?.pages ?? 1);
  readonly total = computed(() => this.meta()?.total ?? 0);

  // Quick filter state — drives the StickyHeader tabs at the top.
  // Uses the same StickyHeaderComponent that powers the Reportes
  // module's navigation (Resumen de Ventas / Por Producto / …) so
  // the user sees a single visual pattern across admin modules:
  // glass surface, left-aligned tab strip, animated green underline
  // on the active tab, primary action on the right.
  readonly quickFilter = signal<'all' | 'overdue' | 'pending' | 'new'>('all');

  readonly quickFilterTabs = computed<StickyHeaderTab[]>(() => [
    { id: 'all', label: 'Todas', icon: 'inbox' },
    { id: 'overdue', label: 'Vencidas', icon: 'alert-triangle' },
    { id: 'pending', label: 'Pendientes', icon: 'clock' },
    { id: 'new', label: 'Nuevas', icon: 'plus' },
  ]);

  // Primary action rendered in the sticky-header's right slot. The
  // "+ Nueva solicitud" lives here (not in the CTA card) so it stays
  // visible regardless of how many PQRs are pending — same pattern as
  // "Ver Analítica" on the Reportes → Ventas view.
  readonly stickyHeaderActions = computed<StickyHeaderActionButton[]>(() => [
    {
      id: 'new-pqr',
      label: 'Nueva solicitud',
      variant: 'primary',
      icon: 'plus',
    },
  ]);

  /**
   * Action button click handler for the sticky-header's right slot.
   * Currently only one action: open the "New PQR" modal.
   */
  onStickyHeaderAction(actionId: string): void {
    if (actionId === 'new-pqr') {
      this.openNewPqrModal();
    }
  }

  setQuickFilter(value: string) {
    // StickyHeaderComponent emits tabChanged as plain `string`; narrow
    // it to the local union so the rest of the method stays type-safe.
    // Anything unrecognised falls back to 'all' so a misconfigured
    // StickyHeaderTab can't poison component state.
    const filter: 'all' | 'overdue' | 'pending' | 'new' =
      value === 'overdue' || value === 'pending' || value === 'new'
        ? value
        : 'all';
    this.quickFilter.set(filter);
    this.query.update((q) => ({ ...q, page: 1 }));
  }

  /**
   * Returns the PQR with the highest urgency from the current list.
   * Drives the primary CTA card "Continuar conversación" — the user
   * lands directly on the conversation that needs attention first.
   *
   * TODO(human): implement the urgency selection logic.
   *
   * Consider:
   *   - Overdue PQRs first (legal risk under Colombian PQR regulation).
   *   - Then pending PQRs by age (oldest first → highest staleness risk).
   *   - Tiebreaker: COMPLAINT/CLAIM before PETITION (tighter SLA: 10d vs 15d).
   *
   * Use `this.slaInfo(pqr)` to classify a ticket as 'ok' | 'warn' | 'overdue'.
   * Return the Pqr object, or null if `this.tickets()` is empty.
   *
   * Stub: returns null so the CTA hides its action button until implemented.
   */
  readonly mostUrgentPqr = computed<Pqr | null>(() => {
    return null;
  });

  /** RouterLink for the CTA action — points at the most urgent PQR. */
  readonly urgentPqrRoute = computed<string[] | null>(() => {
    const pqr = this.mostUrgentPqr();
    return pqr ? ['/admin/pqrs', String(pqr.id)] : null;
  });

  // Note: the previous "mostUrgentPqr" computed + "urgentPqrRoute"
  // helper were removed when the redundant CTA card was deleted — the
  // stats cards (Total / Últimas 24h / Vencidas / Nuevas) and the
  // sticky-header tabs already surface urgency.

  constructor() {
    this.restoreFromUrl();

    // Refleja búsqueda, filtros, pestaña y página en la URL; la primera pasada
    // sólo es lo que se acaba de leer de ella.
    let restored = false;
    effect(() => {
      const { search, status, pqr_type, page } = this.query();
      const quick = this.quickFilter();
      if (restored) {
        untracked(() =>
          this.listUrl.write(LIST_URL, {
            search: search ?? '',
            page: page ?? 1,
            values: {
              status: status ?? null,
              pqr_type: pqr_type ?? null,
              quick: quick === 'all' ? null : quick,
            },
          }),
        );
      }
      restored = true;
    });

    // Auto-refetch whenever query changes.
    effect(() => {
      const q = this.query();
      this.fetch(q);
    });

    // Debounced search — apply 300ms after the user stops typing so
    // they don't have to hit Enter or click "Aplicar" on every keystroke.
    // The `if (q.search === trimmed) return q` short-circuit prevents the
    // initial mount (searchInput === '') from triggering a no-op refetch.
    effect((onCleanup) => {
      const value = this.searchInput();
      const timer = setTimeout(() => {
        const trimmed = value.trim() || undefined;
        this.query.update((q) =>
          q.search === trimmed ? q : { ...q, search: trimmed, page: 1 },
        );
      }, 300);
      onCleanup(() => clearTimeout(timer));
    });

    // Initial stats load.
    this.refreshStats();
  }

  private restoreFromUrl(): void {
    const { search, page, values } = this.listUrl.read(LIST_URL);
    const { quick, ...filters } = values;
    const status = filters['status'] as PqrStatus | undefined;
    const type = filters['pqr_type'] as PqrType | undefined;
    this.filterValues = filters;
    this.statusFilter.set(status ?? '');
    this.typeFilter.set(type ?? '');
    this.searchInput.set(search);
    this.quickFilter.set((quick as 'overdue' | 'pending' | 'new' | undefined) ?? 'all');
    this.query.update((q) => ({ ...q, page, search: search || undefined, status, pqr_type: type }));
  }

  setStatusFilter(value: PqrStatus | '') {
    this.statusFilter.set(value);
    this.query.update((q) => ({
      ...q,
      status: value === '' ? undefined : value,
      page: 1,
    }));
  }

  setTypeFilter(value: PqrType | '') {
    this.typeFilter.set(value);
    this.query.update((q) => ({
      ...q,
      pqr_type: value === '' ? undefined : value,
      page: 1,
    }));
  }

  applySearch() {
    const v = this.searchInput().trim();
    this.query.update((q) => ({ ...q, search: v || undefined, page: 1 }));
  }

  clearSearch() {
    this.searchInput.set('');
    this.query.update((q) => ({ ...q, search: undefined, page: 1 }));
  }

  /**
   * Resets all filters at once — used by the empty state CTA when the
   * user has filtered down to zero results.
   */
  clearAllFilters() {
    this.statusFilter.set('');
    this.typeFilter.set('');
    this.searchInput.set('');
    this.query.update((q) => ({
      ...q,
      status: undefined,
      pqr_type: undefined,
      search: undefined,
      page: 1,
    }));
  }

  private goToLastPage(page: number) {
    this.query.update((q) => ({ ...q, page }));
  }

  goToPage(page: number) {
    const max = this.totalPages();
    if (page < 1 || page > max) return;
    this.query.update((q) => ({ ...q, page }));
  }

  refreshStats() {
    this.adminService.getStats().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        if (res.success) this.stats.set(res.data);
      },
      error: () => {
        /* swallow — stats are non-critical */
      },
    });
  }

  private fetch(q: PqrQuery) {
    this.loading.set(true);
    this.errorMsg.set(null);
    this.adminService.list(q).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        const last = lastPageIfEmptied(res.data.length, res.meta?.total, q.page, q.limit);
        if (last) {
          this.goToLastPage(last);
          return;
        }
        // Quick filter is a client-side post-filter (mirrors super-admin)
        // so the backend stays platform-neutral and we don't need a new
        // endpoint per filter combination. When active, we override the
        // server pagination meta — the filtered set is what the user
        // actually sees, so showing the original server `total` would be
        // confusing.
        const filter = this.quickFilter();
        let data = res.data;
        if (filter !== 'all') {
          data = data.filter((t) => this.matchesQuickFilter(t, filter));
        }
        this.tickets.set(data);
        this.meta.set(
          filter === 'all'
            ? res.meta
            : { total: data.length, page: 1, limit: data.length, pages: 1 },
        );
        this.loading.set(false);
      },
      error: (err) => {
        this.errorMsg.set(
          err?.error?.message ?? 'No se pudo cargar la lista de PQRS.',
        );
        this.loading.set(false);
      },
    });
  }

  /** Predicate used by fetch() to apply the active quick filter. */
  private matchesQuickFilter(
    t: Pqr,
    filter: 'overdue' | 'pending' | 'new',
  ): boolean {
    switch (filter) {
      case 'overdue':
        return this.slaInfo(t).status === 'overdue';
      case 'pending':
        return (
          t.status === 'NEW' ||
          t.status === 'OPEN' ||
          t.status === 'IN_PROGRESS' ||
          t.status === 'WAITING_RESPONSE' ||
          t.status === 'REOPENED'
        );
      case 'new':
        return t.status === 'NEW';
    }
  }

  typeLabel(t: PqrType): string {
    switch (t) {
      case 'PETITION':
        return 'Petición';
      case 'COMPLAINT':
        return 'Queja';
      case 'CLAIM':
        return 'Reclamo';
      case 'SUGGESTION':
        return 'Sugerencia';
      default:
        return t;
    }
  }

  /**
   * Computes the SLA legal status for a PQR.
   *
   * Colombian regulation:
   *  - Peticiones (PETITION): 15 business days (Ley 1755/2015 art. 14)
   *  - Quejas (COMPLAINT): 10 business days (Ley 1474/2011 art. 55)
   *  - Reclamos (CLAIM): 10 business days
   *
   * If the customer doesn't respond in time, administrative silence
   * applies (positive or negative depending on the modality), so this
   * indicator is legally meaningful — it must be shown prominently in
   * the UI for store owners (the "Dueño") so they know which PQRs are
   * at risk today.
   *
   * Returns the number of business days remaining and a status bucket
   * for color coding: 'ok' (>= 5 days), 'warn' (1-4 days), 'overdue'.
   */
  slaInfo(
    pqr: Pqr,
  ): { remaining: number; limit: number; status: 'ok' | 'warn' | 'overdue' } {
    const limit = this.slaLimitFor(pqr.pqr_type);
    const created = pqr.created_at ? new Date(pqr.created_at) : new Date();
    const elapsed = businessDaysBetween(created, new Date());
    const remaining = limit - elapsed;
    if (remaining < 0) return { remaining, limit, status: 'overdue' };
    if (remaining <= 4) return { remaining, limit, status: 'warn' };
    return { remaining, limit, status: 'ok' };
  }

  /**
   * Counts PQRs that still require action (NEW / OPEN / IN_PROGRESS /
   * WAITING_RESPONSE / REOPENED). Used for the primary CTA card.
   */
  pendingCount(): number {
    return this.tickets().filter((t) =>
      ['NEW', 'OPEN', 'IN_PROGRESS', 'WAITING_RESPONSE', 'REOPENED'].includes(
        t.status,
      ),
    ).length;
  }

  overdueCount(): number {
    return this.tickets().filter((t) => {
      const info = this.slaInfo(t);
      return info.status === 'overdue';
    }).length;
  }

  private slaLimitFor(type: PqrType): number {
    switch (type) {
      case 'PETITION':
        return 15;
      case 'COMPLAINT':
      case 'CLAIM':
        return 10;
      default:
        return 15;
    }
  }

  // ── "New PQR" modal state ────────────────────────────────────────────────
  //
  // The store-admin can create PQRs directed to Vendix Corp support.
  // Pre-fills requester info from the auth facade and submits through
  // the authenticated `POST /store/support/pqr` endpoint so the server
  // stamps `source_channel = 'store_panel'` and pins the tenant from JWT.

  readonly descriptionMinLength = 20;
  readonly descriptionMaxLength = 5000;

  readonly showNewPqrModal = signal(false);
  readonly newPqrType = signal<PqrType>('PETITION');
  readonly newPqrTitle = signal('');
  readonly newPqrDescription = signal('');
  readonly newPqrPriority = signal<PqrPriority>('P3');
  readonly newPqrSubmitting = signal(false);
  readonly newPqrError = signal<string | null>(null);

  readonly descriptionTrimLength = computed(
    () => this.newPqrDescription().trim().length,
  );
  readonly descriptionRemainingChars = computed(() =>
    Math.max(0, this.descriptionMinLength - this.descriptionTrimLength()),
  );

  // ── Requester fields captured by the modal ───────────────────────────
  // Pre-filled from the auth facade (the store-admin's own profile)
  // so they don't have to retype their own name/email — but editable
  // when the store-admin is filing on behalf of a customer.
  readonly newPqrRequesterFirstName = signal('');
  readonly newPqrRequesterLastName = signal('');
  readonly newPqrRequesterEmail = signal('');
  readonly newPqrRequesterPhone = signal('');
  readonly newPqrRequesterDocType = signal<'CC' | 'CE' | 'NIT' | 'PA' | ''>('');
  readonly newPqrRequesterDocNum = signal('');

  /** Authenticated user's email — pre-fills the requester field. */
  readonly currentUserEmail = toSignal(this.authFacade.userEmail$, {
    initialValue: '',
  });
  /** Authenticated user's name — pre-fills the requester field. */
  readonly currentUserName = toSignal(this.authFacade.userName$, {
    initialValue: '',
  });

  readonly newPqrTypeOptions: { value: PqrType; label: string; hint: string }[] =
    [
      {
        value: 'PETITION',
        label: 'Petición',
        hint: 'Consulta, solicitud o requerimiento de información.',
      },
      {
        value: 'COMPLAINT',
        label: 'Queja',
        hint: 'Inconformidad con un servicio o proceso de Vendix.',
      },
      {
        value: 'CLAIM',
        label: 'Reclamo',
        hint: 'Solicitud de revisión por algo que afectó tu operación.',
      },
      {
        value: 'SUGGESTION',
        label: 'Sugerencia',
        hint: 'Propuesta de mejora o nueva funcionalidad para Vendix.',
      },
    ];

  /**
   * Priority options shown in the New PQR modal. P0 is intentionally
   * excluded — the public endpoint only accepts P1-P4, reserving P0 for
   * the support team's own triage based on production impact.
   */
  readonly newPqrPriorityOptions: {
    value: PqrPriority;
    label: string;
    hint: string;
  }[] = [
    {
      value: 'P1',
      label: 'Urgente',
      hint: 'Afecta ventas o clientes en producción ahora mismo.',
    },
    {
      value: 'P2',
      label: 'Alta',
      hint: 'Bloquea una operación importante pero tiene workaround.',
    },
    {
      value: 'P3',
      label: 'Normal',
      hint: 'Necesita respuesta pronto, sin bloqueo inmediato.',
    },
    {
      value: 'P4',
      label: 'Baja',
      hint: 'Mejora o pregunta sin impacto en el día a día.',
    },
  ];

  openNewPqrModal(): void {
    this.newPqrType.set('PETITION');
    this.newPqrTitle.set('');
    this.newPqrDescription.set('');
    this.newPqrPriority.set('P3');
    this.newPqrError.set(null);

    // Pre-fill requester fields from the store-admin's own profile so
    // they only need to edit when filing on behalf of a customer.
    // The split helper turns "Andres Meza" into ["Andres", "Meza"].
    // The `?? ''` is defensive: authFacade.userName$ can emit undefined
    // if the user record doesn't have a name set, and `.trim()` on
    // undefined would throw — better to coerce to empty string.
    const fullName = (this.currentUserName() ?? '').trim();
    const [first = '', ...rest] = fullName.split(/\s+/);
    this.newPqrRequesterFirstName.set(first);
    this.newPqrRequesterLastName.set(rest.join(' '));
    this.newPqrRequesterEmail.set(this.currentUserEmail() ?? '');
    this.newPqrRequesterPhone.set('');
    this.newPqrRequesterDocType.set('');
    this.newPqrRequesterDocNum.set('');

    this.showNewPqrModal.set(true);
  }

  closeNewPqrModal(): void {
    if (this.newPqrSubmitting()) return;
    this.showNewPqrModal.set(false);
  }

  canSubmitNewPqr(): boolean {
    return (
      !this.newPqrSubmitting() &&
      this.newPqrTitle().trim().length >= 5 &&
      this.descriptionTrimLength() >= this.descriptionMinLength &&
      this.newPqrRequesterFirstName().trim().length >= 2 &&
      this.newPqrRequesterLastName().trim().length >= 2 &&
      this.newPqrRequesterEmail().trim().length >= 5
    );
  }

  submitNewPqr(): void {
    if (!this.canSubmitNewPqr()) return;
    this.newPqrSubmitting.set(true);
    this.newPqrError.set(null);
    this.adminService
      .create({
        pqr_type: this.newPqrType(),
        name:
          `${this.newPqrRequesterFirstName()} ${this.newPqrRequesterLastName()}`.trim(),
        email: this.newPqrRequesterEmail().trim(),
        subject: this.newPqrTitle().trim(),
        description: this.newPqrDescription().trim(),
        priority: this.newPqrPriority(),
        // Structured requester fields — preferred over the legacy
        // `name`/`email`/`phone` triplet. Tenant scope and origin
        // channel are enforced server-side from the authenticated session.
        requester_first_name: this.newPqrRequesterFirstName().trim(),
        requester_last_name: this.newPqrRequesterLastName().trim(),
        requester_email: this.newPqrRequesterEmail().trim(),
        requester_phone: this.newPqrRequesterPhone().trim() || undefined,
        requester_document_type:
          this.newPqrRequesterDocType() || undefined,
        requester_document_num:
          this.newPqrRequesterDocNum().trim() || undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.newPqrSubmitting.set(false);
          this.showNewPqrModal.set(false);
          if (res.success && res.data?.id) {
            // Navigate to detail by numeric id (matches the :id route
            // param). Previously used ticket_number (string like
            // "PQR-6-00001") which `Number()` parsed to NaN and left
            // the detail page blank because the fetch() guard never
            // fired.
            this.router.navigate(['/admin/pqrs', res.data.id]);
          }
        },
        error: (err) => {
          this.newPqrSubmitting.set(false);
          this.newPqrError.set(
            err?.error?.message ??
              'No se pudo enviar la solicitud. Intenta de nuevo.',
          );
        },
      });
  }

  /**
   * Returns a human-friendly label describing the last response on a PQR,
   * shown in the card list to give the owner context about which
   * conversations are stale and which are active.
   *
   * - "Sin respuesta aún" — no `first_response_at` yet.
   * - "Última respuesta: hoy/ayer/hace N días" — recent (< 30 days).
   * - "Última respuesta: {día} {mes}" — older (absolute short date).
   */
  lastResponseLabel(pqr: Pqr): string {
    const firstResponse = pqr.first_response_at;
    if (!firstResponse) return 'Sin respuesta aún';

    const date = new Date(firstResponse);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays <= 0) return 'Última respuesta: hoy';
    if (diffDays === 1) return 'Última respuesta: ayer';
    if (diffDays < 30) return `Última respuesta: hace ${diffDays} días`;

    const months = [
      'ene', 'feb', 'mar', 'abr', 'may', 'jun',
      'jul', 'ago', 'sep', 'oct', 'nov', 'dic',
    ];
    return `Última respuesta: ${date.getDate()} ${months[date.getMonth()]}`;
  }

  // ── List card configuration ────────────────────────────────────────────
  //
  // Mirrors the customer-list pattern so the store-admin has a single
  // visual model for "list of records". All options-dropdown filters
  // collapse Estado / Tipo into a single "Filtros" trigger; the
  // search input sits in the header next to the dropdown.

  /** Filters surfaced inside the <app-options-dropdown>'s "Filtros" popover. */
  filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'NEW', label: 'Nuevo' },
        { value: 'OPEN', label: 'Abierto' },
        { value: 'IN_PROGRESS', label: 'En progreso' },
        { value: 'WAITING_RESPONSE', label: 'Esperando respuesta' },
        { value: 'RESOLVED', label: 'Resuelto' },
        { value: 'CLOSED', label: 'Cerrado' },
        { value: 'REOPENED', label: 'Reabierto' },
      ],
    },
    {
      key: 'pqr_type',
      label: 'Tipo',
      type: 'select',
      options: [
        { value: '', label: 'Todos' },
        { value: 'PETITION', label: 'Petición' },
        { value: 'COMPLAINT', label: 'Queja' },
        { value: 'CLAIM', label: 'Reclamo' },
        { value: 'SUGGESTION', label: 'Sugerencia' },
      ],
    },
  ];

  /** Two-way bound filter values for the dropdown. */
  filterValues: FilterValues = {};

  /**
   * Actions surfaced inside the <app-options-dropdown>'s "+ Acciones"
   * menu. The primary action (Nueva solicitud) is duplicated in the
   * sticky header — both paths route to the same modal so the operator
   * can reach it from anywhere on the page.
   */
  dropdownActions: DropdownAction[] = [
    {
      label: 'Nueva solicitud',
      icon: 'plus',
      action: 'new-pqr',
      variant: 'primary',
    },
    {
      label: 'Exportar lista',
      icon: 'download',
      action: 'export',
    },
  ];

  // ── Table columns (desktop ≥768px) ─────────────────────────────────────

  /**
   * Returns the legal-SLA caption for a PQR — drives the `title`
   * attribute on the SLA badge so the owner can hover and verify.
   * Centralized here so the table column and the mobile card render
   * the exact same tooltip copy.
   */
  private slaCaption(pqr: Pqr): string {
    const info = this.slaInfo(pqr);
    return `Término legal: ${info.limit} días hábiles (Ley 1755/2015 art. 14 — peticiones; Ley 1474/2011 art. 55 — quejas y reclamos)`;
  }

  pqrColumns: TableColumn[] = [
    {
      key: 'ticket_number',
      label: 'Ticket',
      sortable: true,
      priority: 0,
      cellClass: () => 'mono',
    },
    {
      key: 'pqr_type',
      label: 'Tipo',
      sortable: true,
      priority: 1,
      transform: (val: any) => {
        const labels: Record<string, string> = {
          PETITION: 'Petición',
          COMPLAINT: 'Queja',
          CLAIM: 'Reclamo',
          SUGGESTION: 'Sugerencia',
        };
        return labels[val] ?? val;
      },
    },
    {
      key: 'title',
      label: 'Asunto',
      sortable: true,
      priority: 0,
      width: '280px',
    },
    {
      key: 'sla',
      label: 'SLA',
      priority: 1,
      transform: (_val: any, row?: any) => {
        if (!row) return '';
        const info = this.slaInfo(row);
        if (info.status === 'overdue') return `Vencido · ${-info.remaining}d`;
        return `${info.remaining}d`;
      },
      badge: true,
      badgeConfig: {
        type: 'custom' as const,
        size: 'sm' as const,
        colorFn: (_value: any, item?: any) => {
          if (!item) return null;
          const info = this.slaInfo(item);
          return {
            ok: '#10b981',
            warn: '#f59e0b',
            overdue: '#dc2626',
          }[info.status] ?? null;
        },
      },
    },
    {
      key: 'status',
      label: 'Estado',
      sortable: true,
      priority: 1,
      badge: true,
      badgeConfig: { type: 'status' as const, size: 'sm' as const },
      badgeTransform: (val: any) => {
        const labels: Record<string, string> = {
          NEW: 'Nuevo',
          OPEN: 'Abierto',
          IN_PROGRESS: 'En progreso',
          WAITING_RESPONSE: 'Esperando',
          RESOLVED: 'Resuelto',
          CLOSED: 'Cerrado',
          REOPENED: 'Reabierto',
        };
        return labels[val] ?? val;
      },
    },
    {
      key: 'first_response_at',
      label: 'Última respuesta',
      sortable: true,
      priority: 2,
      transform: (_val: any, row?: any) =>
        row ? this.lastResponseLabel(row) : '',
    },
    {
      key: 'created_at',
      label: 'Radicada',
      sortable: true,
      priority: 2,
      transform: (val: any) =>
        val ? new Date(val).toLocaleDateString() : '-',
    },
  ];

  /** Mobile card config — used by ResponsiveDataView when viewport <768px. */
  pqrCardConfig: ItemListCardConfig = {
    titleKey: 'title',
    titleTransform: (item: any) => item?.title ?? 'Sin asunto',
    subtitleKey: 'ticket_number',
    avatarFallbackIcon: 'message-circle',
    avatarShape: 'circle',
    badgeKey: 'status',
    badgeConfig: { type: 'status' as const, size: 'sm' as const },
    badgeTransform: (val: any) => {
      const labels: Record<string, string> = {
        NEW: 'Nuevo',
        OPEN: 'Abierto',
        IN_PROGRESS: 'En progreso',
        WAITING_RESPONSE: 'Esperando',
        RESOLVED: 'Resuelto',
        CLOSED: 'Cerrado',
        REOPENED: 'Reabierto',
      };
      return labels[val] ?? val ?? '';
    },
    detailKeys: [
      {
        key: 'pqr_type',
        label: 'Tipo',
        icon: 'tag',
        transform: (val: any) => {
          const labels: Record<string, string> = {
            PETITION: 'Petición',
            COMPLAINT: 'Queja',
            CLAIM: 'Reclamo',
            SUGGESTION: 'Sugerencia',
          };
          return labels[val] ?? val;
        },
      },
      {
        key: 'sla',
        label: 'SLA',
        icon: 'clock',
        transform: (_v: any, item?: any) => {
          if (!item) return '-';
          const info = this.slaInfo(item);
          if (info.status === 'overdue') return `Vencido · ${-info.remaining}d`;
          return `${info.remaining}d`;
        },
      },
      {
        key: 'created_at',
        label: 'Radicada',
        icon: 'calendar',
        transform: (val: any) =>
          val ? new Date(val).toLocaleDateString() : '-',
      },
    ],
  };

  /** Row actions — surfaced as icons in the last column. */
  pqrActions: TableAction[] = [
    {
      label: 'Ver',
      tooltip: 'Ver conversación',
      icon: 'eye',
      variant: 'secondary',
      action: (row: any) => this.openPqr(row),
    },
    {
      label: 'Editar',
      tooltip: 'Editar contenido (título, descripción, solicitante)',
      icon: 'edit',
      variant: 'info',
      // Navigates to the detail page with ?edit=content so the
      // destination auto-opens the title / description / requester
      // modal — same behavior as super-admin.
      action: (row: any) => this.editPqr(row),
    },
  ];

  // ── List-card event handlers ───────────────────────────────────────────

  /** Search input handler — wires the header search to the query signal. */
  onSearch(query: string): void {
    this.searchInput.set(query);
    this.query.update((q) => ({
      ...q,
      search: query.trim() || undefined,
      page: 1,
    }));
  }

  /** Filter dropdown change — translates FilterValues into query params. */
  onFilterChange(values: FilterValues): void {
    this.filterValues = values;
    this.statusFilter.set((values['status'] as PqrStatus) ?? '');
    this.typeFilter.set((values['pqr_type'] as PqrType) ?? '');
    this.query.update((q) => ({
      ...q,
      status: values['status'] ? (values['status'] as PqrStatus) : undefined,
      pqr_type: values['pqr_type']
        ? (values['pqr_type'] as PqrType)
        : undefined,
      page: 1,
    }));
  }

  /** Clears all filters from the dropdown's "Limpiar" affordance. */
  onClearFilters(): void {
    this.filterValues = {};
    this.statusFilter.set('');
    this.typeFilter.set('');
    this.query.update((q) => ({
      ...q,
      status: undefined,
      pqr_type: undefined,
      page: 1,
    }));
  }

  /** Routes the dropdown action click to the right handler. */
  onActionClick(action: string): void {
    switch (action) {
      case 'new-pqr':
        this.openNewPqrModal();
        break;
      case 'export':
        this.toastService.info('Exportación próximamente');
        break;
    }
  }

  /** Row click handler — routes the operator to the conversation detail. */
  openPqr(row: Pqr): void {
    this.router.navigate(['/admin/pqrs', row.id]);
  }

  /**
   * Click handler for the Editar action — passes `?edit=content` so the
   * detail page auto-opens the title / description / requester edit
   * modal. Mirrors the same flow as super-admin so the icon does the
   * same thing in both views.
   */
  editPqr(row: Pqr): void {
    if (!row?.id) return;
    this.router.navigate(['/admin/pqrs', row.id], {
      queryParams: { edit: 'content' },
    });
  }
}

/**
 * Counts business days between two dates (excludes Saturday + Sunday).
 * Colombian PQR SLAs are denominated in business days — see slaInfo()
 * for the legal reference. Naive loop, sufficient for the volumes
 * encountered in PQR lists (typically days, not years).
 */
function businessDaysBetween(start: Date, end: Date): number {
  let count = 0;
  const cursor = new Date(start);
  while (cursor < end) {
    cursor.setDate(cursor.getDate() + 1);
    const day = cursor.getDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}