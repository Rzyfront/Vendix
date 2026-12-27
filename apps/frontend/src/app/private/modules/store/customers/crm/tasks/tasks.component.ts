import { Component, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  InputsearchComponent,
  OptionsDropdownComponent,
  ScrollableTabsComponent,
  SpinnerComponent,
  StatsComponent,
  StickyHeaderComponent,
  ToastService,
} from '../../../../../../shared/components';
import type {
  FilterConfig,
  FilterValues,
  ScrollableTab,
  StickyHeaderActionButton,
} from '../../../../../../shared/components';
import { customerVisibleName } from '../../../../../../shared/utils/customer-display-name.util';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmService } from '../shared/crm.service';
import {
  CrmPerson,
  CrmTask,
  CrmTaskStats,
  CrmTasksQuery,
  personName,
} from '../shared/crm.interface';
import {
  crmCanSeeAllTasks,
  formatDateTime,
  isTaskSupporter,
  supportLine,
  taskCompletedMessage,
  taskMoveLine,
} from '../shared/crm.utils';
import { TaskCompleteModalComponent } from '../shared/task-complete-modal.component';
import { TaskFormModalComponent } from '../shared/task-form-modal.component';

type TaskTab = 'all' | 'today' | 'overdue' | 'week' | 'open' | 'done';

const PAGE_SIZE = 30;
/** Key of the people multi-select inside the filters dropdown. */
const PEOPLE_FILTER_KEY = 'assignees';
/** Fixed option of «Personas»: tasks without an assignee. */
const UNASSIGNED_FILTER_VALUE = 'unassigned';

/** Tabs everyone sees; «Todas» goes first only with «ver todas las tareas». */
const BASE_TABS: ScrollableTab[] = [
  { id: 'today', label: 'Mis tareas de hoy', icon: 'sun' },
  { id: 'overdue', label: 'Vencidas', icon: 'alert-triangle' },
  { id: 'week', label: 'Esta semana', icon: 'calendar' },
  { id: 'open', label: 'Pendientes', icon: 'list' },
  { id: 'done', label: 'Hechas', icon: 'check' },
];
const ALL_TAB: ScrollableTab = { id: 'all', label: 'Todas', icon: 'list-checks' };

/**
 * Clientes → Tareas (PLAN-CRM §7, H4). Opens on "Mis tareas de hoy": my
 * overdue tasks (in red) and the ones due today, in the store's timezone.
 *
 * Who can see every task of the store (`store:crm_tasks:read_all`, owner or
 * legacy `store:crm_inbox:assign`) also gets the «Todas» tab (the whole team,
 * no status or date filter) and the «Personas» multi-select, which narrows
 * every tab and the counters to one or more people.
 */
@Component({
  selector: 'app-crm-tasks',
  standalone: true,
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
    ScrollableTabsComponent,
    SpinnerComponent,
    StatsComponent,
    StickyHeaderComponent,
    TaskCompleteModalComponent,
    TaskFormModalComponent,
  ],
  template: `
    <section class="w-full">
      <app-sticky-header
        title="Tareas"
        subtitle="Seguimientos con fecha para no dejar caer a ningún cliente."
        icon="check-square"
        [actions]="headerActions"
        (actionClicked)="openNew()"
      ></app-sticky-header>

      <div class="stats-container mb-4">
        <app-stats
          title="Vencidas"
          [value]="stats()?.overdue ?? 0"
          iconName="alert-triangle"
          iconBgColor="bg-error/10"
          iconColor="text-error"
          [loading]="statsLoading()"
          [clickable]="true"
          (click)="tab.set('overdue')"
        ></app-stats>
        <app-stats
          title="Para hoy"
          [value]="stats()?.today ?? 0"
          iconName="calendar"
          [loading]="statsLoading()"
          [clickable]="true"
          (click)="tab.set('today')"
        ></app-stats>
        <app-stats
          title="Pendientes"
          [value]="stats()?.open ?? 0"
          iconName="list-checks"
          [loading]="statsLoading()"
          [clickable]="true"
          (click)="tab.set('open')"
        ></app-stats>
        <app-stats
          title="Hechas (7 días)"
          [value]="stats()?.done_last_7_days ?? 0"
          iconName="check-circle"
          iconBgColor="bg-success/10"
          iconColor="text-success"
          [loading]="statsLoading()"
        ></app-stats>
      </div>

      <app-card>
        <div class="mb-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <app-scrollable-tabs
            [tabs]="tabs()"
            [activeTab]="tab()"
            size="sm"
            ariaLabel="Filtrar tareas"
            (tabChange)="tab.set($any($event))"
          ></app-scrollable-tabs>
          <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
            @if (canSeeAll() && tab() !== 'today') {
              <app-options-dropdown
                title="Personas"
                [adaptive]="true"
                [filters]="peopleFilters()"
                [filterValues]="peopleValues()"
                [showActions]="false"
                (filterChange)="onPeopleChange($event)"
                (clearAllFilters)="selectedAssignees.set([])"
                data-testid="tasks-people-filter"
              ></app-options-dropdown>
            }
            @if (tab() !== 'today') {
              <app-inputsearch
                placeholder="Buscar tarea..."
                [debounceTime]="350"
                (searchChange)="search.set($event)"
              ></app-inputsearch>
            }
          </div>
        </div>

        @if (error()) {
          <app-empty-state
            icon="alert-triangle"
            title="No pudimos cargar las tareas"
            [description]="error()!"
            [showActionButton]="false"
            [showRefreshButton]="true"
            (refreshClick)="refresh()"
          ></app-empty-state>
        } @else if (loading() && !rows().length) {
          <div class="flex justify-center py-10"><app-spinner></app-spinner></div>
        } @else if (!rows().length) {
          <app-empty-state
            icon="check-square"
            [title]="tab() === 'today' ? 'Nada para hoy' : 'Sin tareas'"
            [description]="
              tab() === 'today'
                ? 'No tienes tareas vencidas ni para hoy.'
                : 'No hay tareas con este filtro.'
            "
            actionButtonText="Nueva tarea"
            (actionClick)="openNew()"
          ></app-empty-state>
        } @else {
          @if (tab() === 'today' && overdueCount()) {
            <p class="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--color-error)]">
              Vencidas ({{ overdueCount() }})
            </p>
          }
          <ul class="flex flex-col divide-y divide-[var(--color-border)]" role="list">
            @for (task of rows(); track task.id) {
              @if (tab() === 'today' && $index === overdueCount() && overdueCount()) {
                <li class="pt-3 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
                  Para hoy
                </li>
              }
              <li class="flex items-start gap-3 py-3">
                <input
                  type="checkbox"
                  class="mt-1 h-4 w-4 cursor-pointer accent-[var(--color-primary)]"
                  [attr.aria-label]="(task.status === 'done' ? 'Reabrir ' : 'Completar ') + task.title"
                  [checked]="task.status === 'done'"
                  [disabled]="busyId() === task.id"
                  (change)="toggle(task, $event)"
                />
                <div class="min-w-0 flex-1">
                  <button
                    type="button"
                    class="text-left text-sm font-semibold text-[var(--color-text-primary)] hover:underline"
                    [class.line-through]="task.status === 'done'"
                    [class.opacity-60]="task.status !== 'pending'"
                    (click)="openEdit(task)"
                  >
                    {{ task.title }}
                  </button>
                  @if (isSupporter(task)) {
                    <app-badge class="ml-2 align-middle" variant="info" size="xs">Apoyo</app-badge>
                  }
                  <div class="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--color-text-secondary)]">
                    @if (task.due_at) {
                      <span
                        class="inline-flex items-center gap-1"
                        [class.font-semibold]="task.is_overdue"
                        [style.color]="task.is_overdue ? 'var(--color-error)' : null"
                      >
                        <app-icon name="clock" [size]="12"></app-icon>
                        {{ task.is_overdue ? 'Venció' : 'Vence' }} {{ dateTime(task.due_at) }}
                      </span>
                    }
                    @if (task.customer) {
                      <a
                        class="inline-flex items-center gap-1 hover:underline"
                        [routerLink]="['/admin/customers', task.customer.id]"
                        [queryParams]="{ tab: 'crm' }"
                      >
                        <app-icon name="user" [size]="12"></app-icon>
                        {{ customerName(task.customer) }}
                      </a>
                    }
                    @if (task.opportunity) {
                      <span class="inline-flex items-center gap-1">
                        <app-icon name="trending-up" [size]="12"></app-icon>
                        {{ moveLine(task) || task.opportunity.title }}
                      </span>
                    }
                    @if (canSeeAll()) {
                      <span>· {{ name(task.assigned_user) || 'Sin responsable' }}</span>
                    }
                    @if (support(task.support_users); as line) {
                      <span>· {{ line }}</span>
                    }
                    @if (task.previous_task; as previous) {
                      <span class="inline-flex items-center gap-1">
                        <app-icon name="git-branch" [size]="12"></app-icon>
                        Viene de «{{ previous.title }}»
                      </span>
                    }
                  </div>
                  @if (task.status === 'done' && task.outcome_note) {
                    <p class="mt-1 flex items-start gap-1 text-xs text-[var(--color-text-secondary)]">
                      <app-icon name="message-square" [size]="12" class="mt-0.5 shrink-0"></app-icon>
                      <!-- Two lines in the list; the detail and the activity show it whole. -->
                      <span class="line-clamp-2 break-words" [title]="task.outcome_note">Resultado: {{ task.outcome_note }}</span>
                    </p>
                  }
                </div>
              </li>
            }
          </ul>
          @if (hasMore()) {
            <div class="mt-4 flex justify-center">
              <app-button variant="outline" size="sm" [loading]="loading()" (clicked)="loadMore()">
                Cargar más
              </app-button>
            </div>
          }
        }
      </app-card>

      <app-crm-task-form-modal
        [isOpen]="modalOpen()"
        (isOpenChange)="modalOpen.set($event)"
        [task]="editing()"
        (saved)="refresh()"
      ></app-crm-task-form-modal>

      <app-crm-task-complete-modal></app-crm-task-complete-modal>
    </section>
  `,
})
export class TasksComponent {
  /** Fija mientras está abierta: «Cargar más» sigue con la misma cantidad. */
  private readonly pageSize = initialPageSize(PAGE_SIZE);
  private readonly crm = inject(CrmService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly route = inject(ActivatedRoute);

  protected readonly headerActions: StickyHeaderActionButton[] = [
    { id: 'new', label: 'Nueva tarea', icon: 'plus', variant: 'primary' },
  ];

  protected readonly tab = signal<TaskTab>('today');
  /**
   * People chosen in «Personas» (user ids as strings) plus the fixed
   * `unassigned` option; empty = no person filter.
   */
  protected readonly selectedAssignees = signal<string[]>([]);
  /** Options of «Personas»: active staff with the tasks permission. */
  protected readonly staff = signal<CrmPerson[]>([]);
  protected readonly search = signal('');
  protected readonly rows = signal<CrmTask[]>([]);
  protected readonly overdueCount = signal(0);
  protected readonly page = signal(1);
  protected readonly totalPages = signal(1);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly stats = signal<CrmTaskStats | null>(null);
  protected readonly statsLoading = signal(false);
  protected readonly busyId = signal<number | null>(null);
  protected readonly modalOpen = signal(false);
  protected readonly editing = signal<CrmTask | null>(null);
  /** Asks whether to move the customer's opportunity when completing. */
  private readonly completer = viewChild.required(TaskCompleteModalComponent);

  protected readonly canSeeAll = computed(() => crmCanSeeAllTasks(this.auth));
  protected readonly tabs = computed<ScrollableTab[]>(() =>
    this.canSeeAll() ? [ALL_TAB, ...BASE_TABS] : BASE_TABS,
  );
  /**
   * `assigned` of the list and the counters. Without «ver todas» always `me`;
   * with it, the chosen people (`12,15`), or with nobody chosen the whole team
   * in «Todas» and «mías» in the other tabs.
   */
  protected readonly assignedParam = computed<string>(() => {
    if (!this.canSeeAll()) return 'me';
    const chosen = this.selectedAssignees();
    if (chosen.includes(UNASSIGNED_FILTER_VALUE)) return 'unassigned';
    if (chosen.length) return chosen.join(',');
    return this.tab() === 'all' ? 'all' : 'me';
  });
  protected readonly peopleFilters = computed<FilterConfig[]>(() => [
    {
      key: PEOPLE_FILTER_KEY,
      label: 'Personas',
      type: 'multi-select',
      options: [
        { value: UNASSIGNED_FILTER_VALUE, label: 'Sin responsable' },
        ...this.staff().map((person) => ({
          value: String(person.id),
          label: personName(person) || `Usuario #${person.id}`,
        })),
      ],
      // Nobody chosen: the whole team in «Todas», only mine in the other tabs.
      placeholder: this.tab() === 'all' ? 'Todo el equipo' : 'Mías',
    },
  ]);
  protected readonly peopleValues = computed<FilterValues>(() => ({
    [PEOPLE_FILTER_KEY]: this.selectedAssignees().map(String),
  }));
  protected readonly hasMore = computed(
    () => this.tab() !== 'today' && this.page() < this.totalPages(),
  );
  protected readonly name = personName;
  protected readonly customerName = customerVisibleName;
  protected readonly dateTime = formatDateTime;
  protected readonly moveLine = taskMoveLine;
  protected readonly support = supportLine;
  /** "Apoyo" badge: the viewer helps with the task without owning it. */
  protected readonly isSupporter = (task: CrmTask) =>
    isTaskSupporter(task, this.auth.userId());

  constructor() {
    effect(() => {
      this.tab();
      this.assignedParam();
      this.search();
      untracked(() => void this.load(true));
    });
    // The counters follow «Personas», so they always match the list below.
    effect(() => {
      this.assignedParam();
      untracked(() => void this.loadStats());
    });
    if (this.canSeeAll()) void this.loadStaff();
    void this.openFromQuery();
  }

  /** «Personas» chose people: their ids, ignoring anything that is not one. */
  onPeopleChange(values: FilterValues): void {
    const raw = values[PEOPLE_FILTER_KEY];
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const chosen = list
      .map((value) => String(value))
      .filter(
        (value) =>
          value === UNASSIGNED_FILTER_VALUE ||
          (Number.isInteger(Number(value)) && Number(value) > 0),
      );
    // «Sin responsable» is exclusive: it cannot be combined with people.
    this.selectedAssignees.set(
      chosen.includes(UNASSIGNED_FILTER_VALUE)
        ? [UNASSIGNED_FILTER_VALUE]
        : [...new Set(chosen)],
    );
  }

  private async loadStaff(): Promise<void> {
    try {
      this.staff.set(await firstValueFrom(this.crm.taskStaff()));
    } catch {
      // Without options the filter stays empty; the list still works.
    }
  }

  /** Enlace `?task=<id>` (p. ej. desde el detalle de una reserva): abre esa tarea una sola vez. */
  private async openFromQuery(): Promise<void> {
    const id = Number(this.route.snapshot.queryParamMap.get('task'));
    if (!Number.isInteger(id) || id <= 0) return;
    try {
      this.openEdit(await firstValueFrom(this.crm.task(id)));
    } catch {
      this.toast.error('No se pudo abrir la tarea');
    }
  }

  openNew(): void {
    this.editing.set(null);
    this.modalOpen.set(true);
  }

  openEdit(task: CrmTask): void {
    this.editing.set(task);
    this.modalOpen.set(true);
  }

  refresh(): void {
    void this.load(true);
    void this.loadStats();
  }

  loadMore(): void {
    void this.load(false);
  }

  async toggle(task: CrmTask, event?: Event): Promise<void> {
    this.busyId.set(task.id);
    try {
      const updated =
        task.status === 'done'
          ? await firstValueFrom(this.crm.reopenTask(task.id))
          : await this.completer().complete(task);
      if (!updated) {
        // Dismissed: nothing changed, so the checkbox goes back.
        const box = event?.target as HTMLInputElement | null;
        if (box) box.checked = task.status === 'done';
        return;
      }
      this.rows.update((rows) => rows.map((row) => (row.id === updated.id ? updated : row)));
      this.toast.success(
        updated.status === 'done' ? taskCompletedMessage(updated) : 'Tarea reabierta',
      );
      // The follow-up created in the same step joins the pending list.
      if (updated.next_task) void this.load(true);
      void this.loadStats();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busyId.set(null);
    }
  }

  private async load(reset: boolean): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      if (this.tab() === 'today') {
        const today = await firstValueFrom(this.crm.tasksToday());
        this.overdueCount.set(today.overdue.length);
        this.rows.set([...today.overdue, ...today.today]);
        this.page.set(1);
        this.totalPages.set(1);
        return;
      }
      const page = reset ? 1 : this.page() + 1;
      const result = await firstValueFrom(this.crm.tasks(this.query(page)));
      this.overdueCount.set(0);
      this.rows.update((rows) => (reset ? result.data : [...rows, ...result.data]));
      this.page.set(result.page);
      this.totalPages.set(result.totalPages);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  private query(page: number): CrmTasksQuery {
    const tab = this.tab();
    return {
      assigned: this.assignedParam(),
      ...(tab === 'overdue' ? { due: 'overdue' as const } : {}),
      ...(tab === 'week' ? { due: 'week' as const, status: 'pending' as const } : {}),
      ...(tab === 'open' ? { status: 'pending' as const } : {}),
      ...(tab === 'done' ? { status: 'done' as const } : {}),
      q: this.search().trim() || undefined,
      page,
      limit: this.pageSize,
    };
  }

  private statsRequest = 0;

  private async loadStats(): Promise<void> {
    // Switching the scope quickly must not let an older answer win.
    const request = ++this.statsRequest;
    this.statsLoading.set(true);
    try {
      // «Hoy» lists only my tasks, so its counters must count only mine.
      const scope = this.tab() === 'today' ? 'me' : this.assignedParam();
      const stats = await firstValueFrom(this.crm.taskStats(scope));
      if (request === this.statsRequest) this.stats.set(stats);
    } catch {
      // The list still works; the counters stay at zero.
    } finally {
      if (request === this.statsRequest) this.statsLoading.set(false);
    }
  }
}
