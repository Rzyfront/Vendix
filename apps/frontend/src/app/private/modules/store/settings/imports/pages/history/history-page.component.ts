import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type TemplateRef,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { type Subscription, timer } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import type { BadgeVariant } from '../../../../../../../shared/components/badge/badge.component';
import { CardComponent } from '../../../../../../../shared/components/card/card.component';
import { ConfirmationModalComponent } from '../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { EmptyStateComponent } from '../../../../../../../shared/components/empty-state/empty-state.component';
import { ListSearchBarComponent } from '../../../../../../../shared/components/list-search-bar/list-search-bar.component';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { PaginationComponent } from '../../../../../../../shared/components/pagination/pagination.component';
import {
  type ItemListCardConfig,
  ResponsiveDataViewComponent,
  type TableAction,
  type TableColumn,
} from '../../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { StatsComponent } from '../../../../../../../shared/components/stats/stats.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../shared/constants/import-decisions';
import {
  IMPORT_PERMISSIONS,
  IMPORT_TARGET_KEYS,
  type ImportRunStatus,
  type ImportTargetKey,
} from '../../../../../../../shared/constants/imports-contract';
import { formatStoreDate } from '../../../../../../../shared/utils/date.util';
import type { BulkUploadStatus } from '../../../../bulk-uploads/bulk-upload-log.interface';
import { ImportOriginBadgeComponent } from '../../components/import-origin-badge/import-origin-badge.component';
import {
  type ImportStatusBadgeInput,
  importStatusBadge,
} from '../../components/import-status-badge/import-status-badge';
import { ImportStatusBadgeComponent } from '../../components/import-status-badge/import-status-badge.component';
import { IMPORT_COMMON_COPY, IMPORT_TARGET_LABELS, importThousands } from '../../constants/copy/common';
import {
  IMPORT_HISTORY_COPY,
  IMPORT_HISTORY_STATUS_LABELS,
  IMPORT_VIA_LABELS,
  type ImportHistoryVia,
  importShortDate,
} from '../../constants/copy/history';
import { IMPORTS_BASE_ROUTE } from '../../constants/import-return';
import {
  ImportHistoryApi,
  type ImportHistoryRow,
  type ImportHistoryStats,
  type ImportHistoryStatusGroup,
} from '../../services/history.api';
import { ImportRunApi } from '../../services/import-run.api';
import { LoadDetailModalComponent } from './load-detail-modal.component';

const PAGE_LIMIT = 20;
/** While something visible is still working, the list refreshes by itself. */
const REFRESH_MS = 10_000;

/** The template loads name their first two statuses differently. */
const LOAD_STATUS: Readonly<Record<BulkUploadStatus, ImportRunStatus>> = {
  queued: 'queued',
  running: 'applying',
  completed: 'completed',
  partial: 'partial',
  failed: 'failed',
};

const WORKING: readonly ImportRunStatus[] = ['analyzing', 'queued', 'applying', 'reverting'];

/** Tokens of the shared badge, for the mobile card (which only takes a color). */
const BADGE_COLORS: Readonly<Record<BadgeVariant, string>> = {
  success: 'var(--color-success)',
  warning: 'var(--color-warning)',
  error: 'var(--color-error)',
  info: 'var(--color-info)',
  neutral: 'var(--color-text-secondary)',
  primary: 'var(--color-text-secondary)',
  service: 'var(--color-text-secondary)',
};

/** A row ready to paint: every text already resolved. */
export interface ImportHistoryItem {
  row: ImportHistoryRow;
  number: string;
  date: string;
  who: string;
  files: string;
  /** Every file name, for the cell tooltip. */
  all_files: string;
  chat_note: string;
  modules: string;
  ai: string;
  state: ImportStatusBadgeInput;
  status_label: string;
  via: ImportHistoryVia;
  via_label: string;
}

/**
 * «Historial» (ODD §14.7): one list for what was loaded with the importer,
 * with the template of each module and with Vex. The server decides which rows
 * each person sees, which ones open and which ones can be discarded. No
 * primary button on this screen (§14.3).
 */
@Component({
  selector: 'app-import-history-page',
  standalone: true,
  imports: [
    CardComponent,
    ConfirmationModalComponent,
    EmptyStateComponent,
    ImportOriginBadgeComponent,
    ImportStatusBadgeComponent,
    ListSearchBarComponent,
    LoadDetailModalComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block w-full' },
  template: `
    <div class="stats-container sticky top-header-tabs z-20 bg-background md:static md:bg-transparent">
      <app-stats
        [title]="copy.statMonth"
        [value]="thousands(stats()?.imports ?? 0)"
        [smallText]="copy.statMonthHint"
        iconName="history"
        [loading]="!stats() && loading()"
      />
      <app-stats
        [title]="copy.statRecords"
        [value]="thousands(stats()?.records ?? 0)"
        [smallText]="copy.statRecordsHint"
        iconName="upload"
        [loading]="!stats() && loading()"
      />
      <!-- These two arrive with their delivery (§16.1): the server sends null until then. -->
      @let aiPercent = stats()?.ai_percent ?? null;
      @if (aiPercent !== null) {
        <app-stats
          [title]="copy.statAi"
          [value]="aiText(aiPercent)"
          [smallText]="copy.statAiHint"
          iconName="sparkles"
        />
      }
      @let undoable = stats()?.undoable ?? null;
      @if (undoable !== null) {
        <app-stats
          [title]="copy.statUndo"
          [value]="thousands(undoable)"
          [smallText]="copy.statUndoHint"
          iconName="rotate-ccw"
        />
      }
    </div>

    <app-card [responsive]="true" [padding]="false">
      <app-list-search-bar
        offset="header-tabs"
        [label]="copy.listName"
        [placeholder]="copy.searchPlaceholder"
        [searchValue]="search()"
        [filters]="filters"
        [filterValues]="filterValues()"
        (searchChange)="onSearch($event)"
        (filterChange)="onFilter($event)"
        (clearAllFilters)="onFilter({})"
      />

      <div class="px-2 pb-2 pt-3 md:p-4">
        @if (working()) {
          <p class="mb-3 text-xs text-text-secondary" role="status">{{ copy.inProgress }}</p>
        }
        @if (failed()) {
          <app-empty-state
            mode="error"
            icon="alert-circle"
            [title]="copy.errorTitle"
            [description]="copy.errorDescription"
            (retry)="load()"
          />
        } @else if (!loading() && items().length === 0) {
          @if (filtering()) {
            <app-empty-state
              mode="filtered"
              icon="search"
              [title]="copy.filteredTitle"
              [description]="copy.filteredDescription"
              (clearFilters)="clearAll()"
            />
          } @else {
            <app-empty-state
              icon="history"
              [title]="copy.emptyTitle"
              [showActionButton]="false"
              [secondaryActionText]="canImport() ? copy.emptyAction : ''"
              (secondaryActionClick)="startImport()"
            />
          }
        } @else {
          <app-responsive-data-view
            [data]="items()"
            [columns]="columns()"
            [cardConfig]="cardConfig"
            [actions]="actions"
            [rowClass]="rowClass"
            [loading]="loading()"
            (rowClick)="open($event)"
          />
          <app-pagination
            [currentPage]="page()"
            [totalPages]="totalPages()"
            [total]="total()"
            [limit]="limit"
            (pageChange)="onPage($event)"
          />
        }
      </div>
    </app-card>

    <ng-template #filesCell let-item>
      <span class="block max-w-xs truncate" [title]="item.all_files">{{ item.files }}</span>
      @if (item.chat_note) {
        <span class="block max-w-xs text-xs text-text-secondary">{{ item.chat_note }}</span>
      }
    </ng-template>
    <ng-template #statusCell let-item>
      <app-import-status-badge [state]="item.state" />
    </ng-template>
    <ng-template #viaCell let-item>
      <app-import-origin-badge [via]="item.via" />
    </ng-template>

    @if (toDiscard()) {
      <app-confirmation-modal
        [isOpen]="true"
        [title]="common.discardConfirmTitle"
        [message]="common.discardConfirmMessage"
        [confirmText]="common.discardConfirmAction"
        [cancelText]="common.discardConfirmBack"
        confirmVariant="danger"
        (confirm)="discard()"
        (isOpenChange)="onDiscardOpenChange($event)"
      />
    }
    @if (loadId(); as id) {
      <app-import-load-detail-modal [loadId]="id" (closed)="loadId.set(null)" />
    }
  `,
})
export class ImportHistoryPageComponent {
  private readonly api = inject(ImportHistoryApi);
  private readonly importApi = inject(ImportRunApi);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly copy = IMPORT_HISTORY_COPY;
  readonly common = IMPORT_COMMON_COPY;
  readonly thousands = importThousands;
  readonly limit = PAGE_LIMIT;

  private readonly rows = signal<ImportHistoryRow[]>([]);
  readonly stats = signal<ImportHistoryStats | null>(null);
  readonly total = signal(0);
  readonly page = signal(1);
  readonly loading = signal(true);
  readonly failed = signal(false);
  readonly search = signal('');
  readonly filterValues = signal<FilterValues>({});
  /** The import waiting for the discard confirmation. */
  readonly toDiscard = signal<ImportHistoryRow | null>(null);
  /** The template or Vex load whose detail is open. */
  readonly loadId = signal<number | null>(null);

  readonly totalPages = computed(() => Math.ceil(this.total() / PAGE_LIMIT));
  readonly filtering = computed(
    () => this.search() !== '' || Object.values(this.filterValues()).some((value) => !!value),
  );
  readonly canImport = computed(() => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.use));
  readonly items = computed<ImportHistoryItem[]>(() => {
    const tz = this.settings.timezone();
    const today = formatStoreDate(new Date(), tz);
    return this.rows().map((row) => this.toItem(row, tz, today));
  });
  readonly working = computed(() => this.items().some((item) => WORKING.includes(item.state.status)));

  private readonly filesCell = viewChild.required<TemplateRef<unknown>>('filesCell');
  private readonly statusCell = viewChild.required<TemplateRef<unknown>>('statusCell');
  private readonly viaCell = viewChild.required<TemplateRef<unknown>>('viaCell');

  readonly columns = computed<TableColumn[]>(() => [
    { key: 'number', label: this.copy.colNumber, priority: 1 },
    { key: 'date', label: this.copy.colDate, priority: 1 },
    { key: 'who', label: this.copy.colWho, priority: 3 },
    { key: 'files', label: this.copy.colFiles, priority: 1, template: this.filesCell() },
    { key: 'modules', label: this.copy.colModules, priority: 1 },
    // Same gate as its card: without AI in this delivery there is nothing to say.
    ...((this.stats()?.ai_percent ?? null) !== null
      ? [{ key: 'ai', label: this.copy.colAi, priority: 3 } satisfies TableColumn]
      : []),
    { key: 'status_label', label: this.copy.colStatus, priority: 1, template: this.statusCell() },
    { key: 'via', label: this.copy.colVia, priority: 1, template: this.viaCell() },
  ]);

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'files',
    subtitleTransform: (item: ImportHistoryItem) =>
      item.row.public_id !== null ? `${item.number} · ${item.via_label}` : item.via_label,
    noteTransform: (item: ImportHistoryItem) => item.chat_note,
    badgeKey: 'status_label',
    badgeConfig: {
      type: 'custom',
      size: 'sm',
      colorFn: (_value: string, item: ImportHistoryItem) => BADGE_COLORS[importStatusBadge(item.state).variant],
    },
    detailKeys: [
      { key: 'date', label: this.copy.colDate, icon: 'calendar' },
      { key: 'who', label: this.copy.colWho, icon: 'user' },
      { key: 'modules', label: this.copy.colModules, icon: 'layers' },
    ],
  };

  /** «Ver» repeats the click on the row for the keyboard and screen readers. */
  readonly actions: TableAction[] = [
    {
      label: ({ row }: ImportHistoryItem) =>
        row.public_id !== null ? this.copy.seeImport(row.number) : this.copy.seeLoad(row.files[0]?.name ?? ''),
      tooltip: this.copy.see,
      icon: 'eye',
      variant: 'ghost',
      show: ({ row }: ImportHistoryItem) => row.can_open,
      action: (item: ImportHistoryItem) => this.open(item),
    },
    {
      label: ({ row }: ImportHistoryItem) => this.copy.discardImport(row.number ?? 0),
      tooltip: this.common.discardConfirmAction,
      icon: 'trash-2',
      variant: 'danger',
      show: ({ row }: ImportHistoryItem) => row.available_actions.includes('discard'),
      action: ({ row }: ImportHistoryItem) => this.toDiscard.set(row),
    },
  ];

  readonly rowClass = (item: ImportHistoryItem): string => (item.row.can_open ? '' : '!cursor-default');

  readonly filters: FilterConfig[] = [
    {
      key: 'status',
      label: this.copy.filterStatus,
      type: 'select',
      placeholder: this.copy.filterAll,
      options: (Object.keys(IMPORT_HISTORY_STATUS_LABELS) as ImportHistoryStatusGroup[])
        .filter((value) => value !== 'undone' || IMPORT_ENABLED_SCOPE.undo)
        .map((value) => ({ value, label: IMPORT_HISTORY_STATUS_LABELS[value] })),
    },
    {
      key: 'module',
      label: this.copy.filterModule,
      type: 'select',
      placeholder: this.copy.filterAll,
      options: IMPORT_TARGET_KEYS.map((value) => ({ value, label: IMPORT_TARGET_LABELS[value] })).sort((a, b) =>
        a.label.localeCompare(b.label, 'es'),
      ),
    },
    {
      key: 'via',
      label: this.copy.filterVia,
      type: 'select',
      placeholder: this.copy.filterAllVias,
      options: (Object.keys(IMPORT_VIA_LABELS) as ImportHistoryVia[]).map((value) => ({
        value,
        label: IMPORT_VIA_LABELS[value],
      })),
    },
  ];

  private request: Subscription | null = null;
  private refresh: Subscription | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.request?.unsubscribe();
      this.refresh?.unsubscribe();
    });
    this.load();
  }

  /** `silent`: the automatic refresh neither shows the skeleton nor empties the list if it fails. */
  load(silent = false): void {
    this.request?.unsubscribe();
    this.refresh?.unsubscribe();
    if (!silent) {
      this.loading.set(true);
      this.failed.set(false);
    }
    const values = this.filterValues();
    this.request = this.api
      .list({
        page: this.page(),
        limit: PAGE_LIMIT,
        search: this.search() || undefined,
        status: (values['status'] as ImportHistoryStatusGroup | null) || undefined,
        module: (values['module'] as ImportTargetKey | null) || undefined,
        via: (values['via'] as ImportHistoryVia | null) || undefined,
      })
      .subscribe({
        next: (result) => {
          this.rows.set(result.rows);
          this.total.set(result.total);
          this.stats.set(result.stats);
          this.failed.set(false);
          this.loading.set(false);
          // The last row of the last page was discarded: go to the page that exists.
          if (result.rows.length === 0 && result.total > 0 && this.page() > this.totalPages()) {
            this.onPage(this.totalPages());
            return;
          }
          this.scheduleRefresh();
        },
        error: () => {
          this.loading.set(false);
          if (silent) this.scheduleRefresh();
          else this.failed.set(true);
        },
      });
  }

  onSearch(term: string): void {
    const search = term.trim();
    if (search === this.search()) return;
    this.search.set(search);
    this.onPage(1);
  }

  onFilter(values: FilterValues): void {
    this.filterValues.set(values);
    this.onPage(1);
  }

  clearAll(): void {
    this.search.set('');
    this.onFilter({});
  }

  onPage(page: number): void {
    this.page.set(page);
    this.load();
  }

  /**
   * An import opens itself, also the one started in the chat with Vex (it has
   * a `public_id`); the template and old Vex loads, their detail of today.
   */
  open({ row }: ImportHistoryItem): void {
    if (!row.can_open) return;
    if (row.public_id !== null) void this.router.navigate([IMPORTS_BASE_ROUTE, row.public_id]);
    else this.loadId.set(row.log_id);
  }

  startImport(): void {
    void this.router.navigate([IMPORTS_BASE_ROUTE, 'new']);
  }

  onDiscardOpenChange(open: boolean): void {
    if (!open) this.toDiscard.set(null);
  }

  discard(): void {
    const publicId = this.toDiscard()?.public_id;
    if (!publicId) return;
    this.importApi
      .cancel(publicId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success(this.common.closureCancelledTitle);
          this.load(true);
        },
        error: () => {
          this.toast.error(this.common.discardError);
          // It may have moved on in another tab: show how it really is.
          this.load(true);
        },
      });
  }

  aiText(percent: number): string {
    return percent > 0 && percent < 1 ? this.copy.aiUnderOne : this.copy.percent(percent);
  }

  private scheduleRefresh(): void {
    if (!this.working()) return;
    this.refresh = timer(REFRESH_MS).subscribe(() => this.load(true));
  }

  private toItem(row: ImportHistoryRow, tz: string, today: string): ImportHistoryItem {
    const names = row.files.map((file) => file.name);
    const state: ImportStatusBadgeInput =
      row.public_id !== null
        ? { status: row.status, needs_input_reason: row.needs_input_reason, close_reason: row.close_reason }
        : { status: LOAD_STATUS[row.status], needs_input_reason: null };
    const kept = row.files.some((file) => file.chat_attachment === 'linked');
    const deleted = row.files.some((file) => file.chat_attachment === 'deleted');
    return {
      row,
      number: row.number === null ? this.copy.none : `#${row.number}`,
      date: importShortDate(formatStoreDate(row.created_at, tz), today),
      who: row.user_name ?? this.copy.none,
      files:
        names.length === 0
          ? this.copy.noFiles
          : names.length === 1
            ? names[0]
            : this.copy.moreFiles(names[0], names.length - 1),
      all_files: names.join(', '),
      chat_note: kept ? this.copy.chatFileKept : deleted ? this.copy.chatFileDeleted : '',
      modules:
        row.modules.map((m) => this.copy.module(IMPORT_TARGET_LABELS[m.target], m.count)).join(' · ') || this.copy.none,
      ai: row.ai_percent === null ? this.copy.none : this.aiText(row.ai_percent),
      state,
      status_label: importStatusBadge(state).label,
      via: row.via,
      via_label: IMPORT_VIA_LABELS[row.via],
    };
  }
}
