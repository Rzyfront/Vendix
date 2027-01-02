import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type TemplateRef,
  afterRenderEffect,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { type Observable, type Subscription, catchError, concatMap, from, map, of, takeWhile, throwError, toArray } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../../../../shared/components/card/card.component';
import { EmptyStateComponent } from '../../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { InputsearchComponent } from '../../../../../../../shared/components/inputsearch/inputsearch.component';
import {
  type ItemListCardConfig,
  ResponsiveDataViewComponent,
  type TableAction,
  type TableColumn,
} from '../../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { IMPORT_PERMISSIONS } from '../../../../../../../shared/constants/imports-contract';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ImportVexComponent } from '../../components/import-vex/import-vex.component';
import { IMPORT_ARCHIVE_COPY, importArchiveDate, importArchiveKindCopy } from '../../constants/copy/archive';
import { importThousands } from '../../constants/copy/common';
import { IMPORTS_BASE_ROUTE } from '../../constants/import-return';
import {
  ImportArchiveApi,
  type ImportArchiveFilter,
  type ImportArchiveKind,
  type ImportArchiveListEntry,
  type ImportArchivePage,
  type ImportArchiveSet,
  type ImportArchiveUnsaved,
} from '../../services/archive.api';
import { archiveErrorText } from './archive-error';
import { type ArchiveFilters, ImportArchiveFilterModalComponent } from './archive-filter-modal.component';
import { ImportArchiveFilesModalComponent } from './archive-files-modal.component';
import { ImportArchiveImportNowComponent } from './archive-import-now.component';
import { ImportArchiveRowModalComponent } from './archive-row-modal.component';
import { ImportArchivePersonModalComponent } from './erasure/archive-person-modal.component';
import { IMPORT_ERASURE_COPY } from './erasure/archive-erasure.copy';
import { archiveSearchWithin, archiveSearchesOf, archiveWayOf, isArchiveDocument } from './archive-search';

/** A row ready to paint: never a code of the server. */
export interface ImportArchiveItem {
  key: string;
  entry: ImportArchiveListEntry;
  /** Its number, or which row it is. */
  title: string;
  date: string;
  party: string;
  party_note: string;
  total: string;
  /** What the previous system said of it; without it, what happened in Vendix. */
  state: string;
  /** What happened in Vendix, when the state above does not say it. */
  note: string;
}

interface Found {
  /** How what was typed was read, without what was chosen in «Filtrar». */
  search: ImportArchiveFilter;
  filter: ImportArchiveFilter;
  page: ImportArchivePage;
}

/** One meaning of what was typed: what it brought, or why it could not be looked for. */
type Tried = Found | { search: ImportArchiveFilter; refused: string };

/** So many files are offered to import over the list; the rest, in «Descargar». */
const IMPORTABLE_SHOWN = 3;

/**
 * «Datos del sistema anterior» (ODD §18.5): the rows kept from every import, by
 * type, only to consult them. The box looks for a number, a document, a name or
 * a date without asking which; nothing somebody looks for goes in the address.
 */
@Component({
  selector: 'app-import-archive-page',
  standalone: true,
  imports: [
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    FormsModule,
    IconComponent,
    ImportArchiveFilesModalComponent,
    ImportArchiveFilterModalComponent,
    ImportArchiveImportNowComponent,
    ImportArchivePersonModalComponent,
    ImportArchiveRowModalComponent,
    ImportVexComponent,
    InputsearchComponent,
    ResponsiveDataViewComponent,
    SpinnerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block pb-4' },
  template: `
    <h1 class="sr-only">{{ copy.title }}. {{ copy.readOnly }}</h1>

    @if (kindsProblem()) {
      <app-import-vex pose="sorry" class="mx-auto mt-4 flex h-40 justify-center" />
      <app-empty-state
        mode="error"
        icon="alert-circle"
        [title]="copy.errorTitle"
        [description]="kindsProblem()"
        (retry)="loadKinds()"
      />
    } @else if (kinds() === null) {
      <div class="flex justify-center py-12" role="status">
        <app-spinner />
        <span class="sr-only">{{ copy.loading }}</span>
      </div>
    } @else if (kinds()!.length === 0 && unsaved(); as pending) {
      <app-import-vex [pose]="pending.state === 'saving' ? 'hello' : 'sorry'" class="mx-auto mt-4 flex h-40 justify-center" />
      <app-empty-state
        icon="archive"
        [title]="copy.unsavedTitles[pending.state]"
        [description]="unsavedText()"
        [showActionButton]="false"
        [secondaryActionText]="copy.checkAgain"
        (secondaryActionClick)="loadKinds()"
      />
    } @else if (kinds()!.length === 0) {
      <app-import-vex pose="hello" class="mx-auto mt-4 flex h-40 justify-center" />
      <app-empty-state
        icon="archive"
        [title]="copy.emptyTitle"
        [description]="copy.emptyDescription"
        [showActionButton]="false"
        [secondaryActionText]="canImport() ? copy.emptyAction : ''"
        (secondaryActionClick)="startImport()"
      />
    } @else {
      @if (unsaved(); as pending) {
        <div class="mb-3" data-testid="archive-unsaved">
          <app-alert-banner [variant]="pending.state === 'saving' ? 'info' : 'warning'" icon="info" tone="token">{{ unsavedText() }}</app-alert-banner>
        </div>
      }
      <div class="flex flex-col gap-3 lg:flex-row lg:items-start lg:gap-5">
        <nav
          class="rounded-2xl border border-border bg-surface p-2 lg:w-60 lg:shrink-0 lg:p-3"
          [attr.aria-label]="copy.kindsLabel"
        >
          <ul class="relative flex gap-1 overflow-x-auto p-0.5 lg:flex-col lg:overflow-visible">
            @for (option of kindOptions(); track option.kind) {
              <li class="shrink-0">
                <button
                  type="button"
                  class="flex min-h-11 w-full items-center justify-between gap-3 whitespace-nowrap rounded-xl px-3 text-left text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 lg:whitespace-normal"
                  [class]="
                    option.kind === kind() ? 'bg-blue-100 text-blue-800' : 'text-text-primary hover:bg-primary/5'
                  "
                  [attr.aria-current]="option.kind === kind() ? 'true' : null"
                  [attr.data-kind]="option.kind"
                  (click)="choose(option.kind)"
                >
                  <span>{{ option.label }}</span>&ngsp;
                  @if (option.locked) {
                    <app-icon name="lock" [size]="14" aria-hidden="true" />
                    <span class="sr-only">{{ copy.lockedKind }}</span>
                  } @else {
                    <span class="font-medium tabular-nums" [class.text-text-secondary]="option.kind !== kind()">{{
                      option.total
                    }}</span>
                  }
                </button>
              </li>
            }
          </ul>
        </nav>

        <app-card class="block min-w-0 flex-1" [padding]="false" [responsive]="true">
          @if (locked()) {
            <app-empty-state
              icon="lock"
              [title]="copy.lockedTitle"
              [description]="copy.lockedDescription"
              [showActionButton]="false"
            />
          } @else {
            <div role="search" class="flex items-center gap-2 px-2 pt-2 md:px-4 md:pt-4">
              <app-inputsearch
                class="min-w-0 flex-1"
                size="md"
                [placeholder]="copy.searchPlaceholder(kind())"
                [ariaLabel]="copy.searchLabel(kindLabel(), kind())"
                [debounceTime]="500"
                [ngModel]="typed()"
                (searchChange)="onSearch($event)"
              />
              <app-button variant="outline" [ariaLabel]="copy.filterPeriod(period())" (clicked)="filtering.set(true)">
                <app-icon slot="icon" name="calendar" [size]="16" />
                <span class="hidden whitespace-nowrap sm:inline">{{ period() }}</span>
              </app-button>
            </div>

            <div class="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-2 py-2 md:px-4">
              <p class="text-sm text-text-secondary" role="status" aria-live="polite" data-testid="archive-count">
                {{ loading() ? copy.searching : total() === null ? '' : copy.count(kind(), total()!, searched()) }}
              </p>
              <p class="text-sm text-text-secondary" aria-live="polite" data-testid="archive-read-as">{{ readAsText() }}</p>
              @for (other of otherWays(); track other.label) {
                <button
                  type="button"
                  class="min-h-8 rounded-md text-sm font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                  (click)="searchAs(other.search)"
                >
                  {{ other.label }}
                </button>
              }
              @if (hasFilters()) {
                <button
                  type="button"
                  class="min-h-8 rounded-md text-sm font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                  (click)="applyFilters({})"
                >
                  {{ copy.clearFilters }}
                </button>
              }
            </div>

            @if (notice()) {
              <div class="px-2 pb-3 md:px-4" data-testid="archive-notice">
                <app-alert-banner variant="info" icon="info" tone="token">{{ notice() }}</app-alert-banner>
              </div>
            }
            @if (lockedSome()) {
              <p class="px-2 pb-3 text-xs text-text-secondary md:px-4">{{ copy.lockedSome }}</p>
            }

            @if (importable().length > 0) {
              <section class="mx-2 mb-3 rounded-xl border border-border bg-background p-3 md:mx-4" data-testid="archive-importable">
                <p class="text-sm text-text-primary">{{ copy.importReady }}</p>
                <ul class="mt-2 flex flex-col gap-3">
                  @for (set of importable().slice(0, importableShown); track set.id) {
                    <li>
                      <p class="mb-1 break-words text-xs text-text-secondary">{{ copy.importOf(set.name, set.import.number) }}</p>
                      <app-import-archive-import-now [archiveId]="set.id" [name]="set.name" />
                    </li>
                  }
                </ul>
                @if (importable().length > importableShown) {
                  <p class="mt-2 text-xs text-text-secondary">{{ copy.importMore(importable().length - importableShown) }}</p>
                }
              </section>
            }

            <div class="px-2 pb-2 md:px-0 md:pb-0">
              @if (problem()) {
                <app-empty-state
                  mode="error"
                  icon="alert-circle"
                  [title]="copy.errorTitle"
                  [description]="problem()"
                  (retry)="load()"
                />
              } @else if (!loading() && items().length === 0) {
                @if (searched()) {
                  <app-empty-state
                    mode="filtered"
                    icon="search"
                    [title]="copy.notFoundTitle"
                    [description]="hint()"
                    (clearFilters)="clearAll()"
                  />
                } @else {
                  <app-empty-state
                    icon="archive"
                    [title]="copy.emptyKindTitle"
                    [description]="copy.emptyKindDescription"
                    [showActionButton]="false"
                  />
                }
              } @else {
                <app-responsive-data-view
                  [data]="items()"
                  [columns]="columns()"
                  [cardConfig]="cardConfig"
                  [mobileActions]="cardActions"
                  rowIdKey="key"
                  [loading]="loading()"
                  (rowClick)="opened.set($event)"
                />
                @if (cursor() && !loading()) {
                  <div class="flex justify-center p-3">
                    <app-button variant="outline" size="sm" [loading]="loadingMore()" (clicked)="more()">{{
                      copy.more
                    }}</app-button>
                  </div>
                }
              }
            </div>

            <footer class="flex flex-wrap items-center gap-x-1.5 border-t border-border px-2 py-3 text-sm text-text-secondary md:px-4">
              <span>{{ copy.footer }}</span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                class="min-h-8 rounded-md font-semibold text-primary-on-tint hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:no-underline disabled:opacity-50"
                aria-haspopup="dialog"
                [disabled]="!canDownload()"
                (click)="downloading.set(true)"
              >
                {{ copy.download }}
              </button>
              @if (canDelete()) {
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  class="min-h-8 rounded-md font-semibold text-primary-on-tint hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                  aria-haspopup="dialog"
                  (click)="erasing.set(true)"
                >
                  {{ personAction }}
                </button>
              }
            </footer>
          }
        </app-card>
      </div>
    }

    <ng-template #numberCell let-item>
      <button
        type="button"
        class="block min-w-28 max-w-xs break-words rounded-md text-left font-bold text-text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
        aria-haspopup="dialog"
        [attr.aria-label]="copy.open(item.title)"
        (click)="opened.set(item); $event.stopPropagation()"
      >
        {{ item.title }}
      </button>
    </ng-template>
    <ng-template #partyCell let-item>
      <span class="block max-w-xs break-words">{{ item.party }}</span>
      @if (item.party_note) {
        <span class="block max-w-xs text-xs text-text-secondary">{{ item.party_note }}</span>
      }
    </ng-template>
    <ng-template #stateCell let-item>
      <div class="ml-auto min-w-40 max-w-xs">
        <app-badge variant="info">{{ item.state }}</app-badge>
        @if (item.note) {
          <span class="mt-1 block text-xs text-text-secondary">{{ item.note }}</span>
        }
      </div>
    </ng-template>

    @if (filtering()) {
      <app-import-archive-filter-modal
        [filters]="filters()"
        (applied)="applyFilters($event)"
        (closed)="filtering.set(false)"
      />
    }
    @if (opened(); as item) {
      <app-import-archive-row-modal [entry]="item.entry" [title]="item.title" (closed)="opened.set(null)" />
    }
    @if (downloading()) {
      <app-import-archive-files-modal
        [label]="kindLabel()"
        [sets]="sets()"
        [failed]="setsFailed()"
        [filter]="shownFilter()"
        [canImport]="canImport()"
        [canDelete]="canDelete()"
        (removed)="onErased()"
        (retry)="loadSets()"
        (closed)="downloading.set(false)"
      />
    }
    @if (erasing()) {
      <app-import-archive-person-modal (closed)="onPersonClosed($event)" />
    }
  `,
})
export class ImportArchivePageComponent {
  private readonly api = inject(ImportArchiveApi);
  private readonly auth = inject(AuthFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly copy = IMPORT_ARCHIVE_COPY;
  readonly canImport = computed(() => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.use));
  /** The owner, or whoever they let; the server checks it again. */
  readonly canDelete = computed(() => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.archive_delete));
  readonly personAction = IMPORT_ERASURE_COPY.personAction;

  readonly kinds = signal<readonly ImportArchiveKind[] | null>(null);
  readonly kindsProblem = signal('');
  /** An import whose rows are not here yet: the page never says «nothing» for it. */
  readonly unsaved = signal<ImportArchiveUnsaved | null>(null);
  readonly unsavedText = computed(() => {
    const unsaved = this.unsaved();
    return unsaved ? this.copy[unsaved.state](unsaved.import_number) : '';
  });
  readonly kind = signal('');
  readonly kindOptions = computed(() => {
    const kinds = this.kinds() ?? [];
    return kinds.map((entry) => {
      const short = importArchiveKindCopy(entry.kind).label;
      // Another type may already be called so («Compras»).
      const taken = kinds.some((other) => other.kind !== entry.kind && other.label === short);
      return {
        kind: entry.kind,
        label: short && !taken ? short : entry.label,
        total: importThousands(entry.total),
        locked: entry.sets === 0 && entry.locked_sets > 0,
      };
    });
  });
  private readonly chosen = computed(() => this.kindOptions().find((option) => option.kind === this.kind()));
  readonly kindLabel = computed(() => this.chosen()?.label ?? '');
  readonly locked = computed(() => this.chosen()?.locked ?? false);
  readonly lockedSome = computed(
    () => !this.locked() && (this.kinds()?.find((entry) => entry.kind === this.kind())?.locked_sets ?? 0) > 0,
  );

  /** What was typed and what was chosen in «Filtrar». Only here: never in the address. */
  readonly typed = signal('');
  readonly filters = signal<ArchiveFilters>({});
  readonly hasFilters = computed(() => Object.keys(this.filters()).length > 0);
  readonly searched = computed(() => this.typed().trim() !== '' || this.hasFilters());

  private readonly entries = signal<readonly ImportArchiveListEntry[]>([]);
  /** The meaning of the search that is on the screen: «Ver más» and the Excel go on with it. */
  readonly shownFilter = signal<ImportArchiveFilter>({});
  /** The meaning the person asked for, when the first one was not it. */
  private readonly meaning = signal<ImportArchiveFilter | null>(null);
  /** The meanings that were looked for to get to what is on the screen. */
  private readonly readAs = signal<readonly ImportArchiveFilter[]>([]);
  /** «Buscamos «2023» por número»: the box does not ask which, so the page says it. */
  readonly readAsText = computed(() => {
    const ways = this.readAs().flatMap((search) => archiveWayOf(search) ?? []);
    return ways.length ? this.copy.readAs(this.typed().trim(), ways) : '';
  });
  /** What else it may have meant, still to be looked for. */
  readonly otherWays = computed(() => {
    const read = this.readAs().map(archiveWayOf);
    if (!read.some(Boolean)) return [];
    return archiveSearchesOf(this.typed()).flatMap((search) => {
      const way = archiveWayOf(search);
      return way && !read.includes(way) && archiveSearchWithin(this.filters(), search) ? [{ search, label: this.copy.searchAs(way) }] : [];
    });
  });
  readonly total = signal<number | null>(null);
  readonly cursor = signal<string | null>(null);
  readonly notice = signal('');
  /** What was typed was looked for as a number and these files have none. */
  private readonly withoutNumber = signal<'all' | 'some' | null>(null);
  readonly problem = signal('');
  readonly loading = signal(false);
  readonly loadingMore = signal(false);
  /** No meaning of what was typed could be looked for: there is nothing on the screen to download. */
  private readonly unanswered = signal(false);
  /** Only what is on the screen: without an answer to the search, «Descargar» would bring everything. */
  readonly canDownload = computed(() => !this.loading() && !this.problem() && !this.unanswered());
  private request?: Subscription;

  readonly sets = signal<readonly ImportArchiveSet[] | null>(null);
  readonly setsFailed = signal(false);
  /** Tables that stayed out and Vendix loads now. */
  readonly importable = computed(() => (this.canImport() ? (this.sets() ?? []).filter((set) => set.can_import) : []));
  readonly importableShown = IMPORTABLE_SHOWN;
  private setsRequest?: Subscription;

  readonly filtering = signal(false);
  readonly downloading = signal(false);
  /** «Borrar datos de una persona». */
  readonly erasing = signal(false);
  readonly opened = signal<ImportArchiveItem | null>(null);

  readonly items = computed(() => this.entries().map((entry) => this.toItem(entry)));

  /** «2025 a 2026»: the dates chosen or, without them, the ones there are. */
  readonly period = computed(() => {
    const { date_from, date_to } = this.filters();
    const years = (from: string, to: string): string => this.copy.period(from.slice(0, 4), to.slice(0, 4));
    if (date_from && date_to) {
      const whole = date_from.endsWith('-01-01') && date_to.endsWith('-12-31');
      return whole ? years(date_from, date_to) : this.copy.period(importArchiveDate(date_from), importArchiveDate(date_to));
    }
    if (date_from) return this.copy.since(importArchiveDate(date_from));
    if (date_to) return this.copy.until(importArchiveDate(date_to));
    const periods = (this.sets() ?? []).flatMap((set) => (set.period ? [set.period] : []));
    if (periods.length === 0) return this.copy.allDates;
    return years(periods.map((p) => p.from).sort()[0], periods.map((p) => p.to).sort().at(-1)!);
  });

  /** What to try when there is nothing, by what was typed. The name says it in the notice of the server. */
  readonly hint = computed(() => {
    const searches = archiveSearchesOf(this.typed());
    const withoutNumber = this.withoutNumber();
    if (withoutNumber) return withoutNumber === 'all' ? this.copy.noNumberToFind(this.kind()) : this.copy.someWithoutNumber(this.kind());
    if (searches.some((search) => search.document) && isArchiveDocument(this.typed())) return this.copy.notFoundDocument;
    if (searches.some((search) => search.number) && !searches.some((search) => search.name)) {
      return this.copy.notFoundNumber(this.kind());
    }
    return this.copy.notFoundOther;
  });

  private readonly box = viewChild(InputsearchComponent);

  private readonly numberCell = viewChild<TemplateRef<unknown>>('numberCell');
  private readonly partyCell = viewChild<TemplateRef<unknown>>('partyCell');
  private readonly stateCell = viewChild<TemplateRef<unknown>>('stateCell');

  /** Only the columns this type has something for: a list of products has no date nor total. */
  readonly columns = computed<TableColumn[]>(() => {
    const words = importArchiveKindCopy(this.kind());
    const entries = this.entries();
    const some = (has: (entry: ImportArchiveListEntry) => unknown): boolean => entries.length === 0 || entries.some(has);
    return [
      ...(some((e) => e.entry_date) ? [{ key: 'date', label: this.copy.colDate, cellClass: () => 'whitespace-nowrap', priority: 1 }] : []),
      { key: 'title', label: words.number, template: this.numberCell(), priority: 1 },
      ...(some((e) => e.third_party ?? e.content_note)
        ? [{ key: 'party', label: words.party, template: this.partyCell(), grow: true, priority: 1 }]
        : []),
      ...(some((e) => e.total)
        ? [{ key: 'total', label: this.copy.colTotal, align: 'right' as const, cellClass: () => 'font-bold tabular-nums', priority: 1 }]
        : []),
      { key: 'state', label: this.copy.colState, align: 'right', template: this.stateCell(), priority: 1 },
    ];
  });

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'title',
    subtitleKey: 'party',
    noteTransform: (item: ImportArchiveItem) => [item.note, item.party_note].filter(Boolean).join(' '),
    badgeKey: 'state',
    badgeConfig: { type: 'custom', colorFn: () => 'rgb(var(--color-info-700-rgb))' },
    detailKeys: [{ key: 'date', label: this.copy.colDate, icon: 'calendar' }],
    footerKey: 'total',
    footerLabel: this.copy.colTotal,
    footerStyle: 'prominent',
  };
  readonly cardActions: TableAction[] = [
    {
      label: (item: ImportArchiveItem) => this.copy.open(item.title),
      icon: 'eye',
      variant: 'ghost',
      action: (item: ImportArchiveItem) => this.opened.set(item),
    },
  ];

  /** What opened the dialog: it is taken away with its focus, so the page gives the focus back. */
  private opener: Element | null = null;
  private readonly inDialog = computed(() => this.filtering() || this.downloading() || this.erasing() || this.opened() !== null);

  constructor() {
    afterRenderEffect(() => {
      if (this.inDialog()) {
        this.opener = document.activeElement;
      } else if (this.opener instanceof HTMLElement) {
        this.opener.focus();
        this.opener = null;
      }
    });
    void this.currency.loadCurrency();
    this.loadKinds();
  }

  loadKinds(): void {
    this.kindsProblem.set('');
    this.kinds.set(null);
    this.api
      .kinds()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ kinds, unsaved }) => {
          this.unsaved.set(unsaved);
          this.kinds.set(kinds);
          const first = kinds.find((entry) => entry.sets > 0) ?? kinds[0];
          if (first) this.choose(first.kind);
        },
        error: async (error: unknown) =>
          this.kindsProblem.set(await archiveErrorText(error, this.copy.errorDescription)),
      });
  }

  /** Another type, with the same search: the sales of Laura and then her payments. */
  choose(kind: string): void {
    if (kind === this.kind()) return;
    this.kind.set(kind);
    this.request?.unsubscribe();
    this.setsRequest?.unsubscribe();
    this.sets.set(null);
    if (this.locked()) return;
    this.load();
    this.loadSets();
  }

  onPersonClosed(erased: boolean): void {
    this.erasing.set(false);
    if (erased) this.onErased();
  }

  /** What is on the screen may not be there any more: it is asked for again, from the types. */
  onErased(): void {
    this.downloading.set(false);
    this.request?.unsubscribe();
    this.setsRequest?.unsubscribe();
    this.kind.set('');
    this.typed.set('');
    this.meaning.set(null);
    this.filters.set({});
    this.loadKinds();
  }

  loadSets(): void {
    this.setsFailed.set(false);
    this.sets.set(null);
    this.setsRequest?.unsubscribe();
    this.setsRequest = this.api
      .sets(this.kind())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (sets) => this.sets.set(sets), error: () => this.setsFailed.set(true) });
  }

  onSearch(text: string): void {
    if (text === this.typed()) return;
    this.typed.set(text);
    this.meaning.set(null);
    this.load();
  }

  /** «2023» brought an invoice, and the person wanted the year. */
  searchAs(search: ImportArchiveFilter): void {
    this.meaning.set(search);
    this.load();
  }

  applyFilters(filters: ArchiveFilters): void {
    this.filtering.set(false);
    this.filters.set(filters);
    this.load();
  }

  /** The box clears itself: it does not repeat its last search, so it has to know that it is over. */
  clearAll(): void {
    this.box()?.clearInput();
    this.typed.set('');
    this.meaning.set(null);
    this.applyFilters({});
  }

  /** Tries each meaning of what was typed until one brings something. */
  load(): void {
    this.request?.unsubscribe();
    this.loading.set(true);
    this.loadingMore.set(false);
    this.problem.set('');
    this.notice.set('');
    this.withoutNumber.set(null);
    this.entries.set([]);
    this.cursor.set(null);
    this.total.set(null);
    this.shownFilter.set({});
    this.readAs.set([]);
    this.unanswered.set(false);
    const meaning = this.meaning();
    this.request = from(meaning ? [meaning] : archiveSearchesOf(this.typed()))
      .pipe(
        concatMap((search) => this.attempt(search)),
        takeWhile((tried) => !('page' in tried) || tried.page.rows.length === 0, true),
        toArray(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (tried) => {
          const found = tried.filter((one): one is Found => 'page' in one);
          const shown = found.find(({ page }) => page.rows.length > 0);
          this.loading.set(false);
          if (shown) this.show(shown);
          else this.showNothing(tried, found[0]);
        },
        error: async (error: unknown) => {
          const request = this.request;
          const text = await archiveErrorText(error, this.copy.searchError);
          if (request !== this.request) return;
          this.loading.set(false);
          this.problem.set(text);
        },
      });
  }

  more(): void {
    const cursor = this.cursor();
    if (!cursor || this.loadingMore()) return;
    this.loadingMore.set(true);
    this.request = this.api
      .search(this.kind(), this.shownFilter(), cursor)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (page) => {
          this.loadingMore.set(false);
          this.entries.update((entries) => [...entries, ...page.rows]);
          this.cursor.set(page.next_cursor);
          if (page.notice) this.notice.set(page.notice);
        },
        error: async (error: unknown) => {
          this.toast.error(await archiveErrorText(error, this.copy.moreError));
          this.loadingMore.set(false);
        },
      });
  }

  startImport(): void {
    void this.router.navigate([IMPORTS_BASE_ROUTE, 'new']);
  }

  private show({ search, filter, page }: Found): void {
    this.readAs.set([search]);
    this.shownFilter.set(filter);
    this.entries.set(page.rows);
    this.cursor.set(page.next_cursor);
    this.total.set(page.total ?? page.rows.length);
    this.notice.set(page.notice ?? '');
  }

  /** Nothing in any meaning: every notice counts, the one of the name too («Tienda 24» was first looked for as a number). */
  private showNothing(tried: readonly Tried[], first?: Found): void {
    if (first) this.show(first);
    else this.total.set(0);
    this.readAs.set(tried.flatMap((one) => ('page' in one ? [one.search] : [])));
    this.unanswered.set(!first);
    this.withoutNumber.set(tried.flatMap((one) => ('page' in one && one.page.without_number) || []).at(0) ?? null);
    const said = tried.map((one) => {
      if ('page' in one) return one.page.notice;
      // Half a document is only worth saying when nothing else could be looked for.
      return !first || one.search.name || one.search.date_from ? one.refused : null;
    });
    this.notice.set([...new Set(said.filter(Boolean))].join(' '));
  }

  /** A meaning the server refuses (half a document) is not the end: the next one is tried. */
  private attempt(search: ImportArchiveFilter): Observable<Tried> {
    const filter = archiveSearchWithin(this.filters(), search);
    if (!filter) return of({ search, refused: this.copy.notFoundPeriod(this.typed().trim(), this.period()) });
    return this.api.search(this.kind(), filter).pipe(
      map((page): Tried => ({ search, filter, page })),
      catchError((error: { status?: number }) =>
        error?.status === 400
          ? from(archiveErrorText(error, this.copy.searchError)).pipe(map((refused): Tried => ({ search, refused })))
          : throwError(() => error),
      ),
    );
  }

  private toItem(entry: ImportArchiveListEntry): ImportArchiveItem {
    const { none } = this.copy;
    // Why a row stayed out is always said, except what the whole type already says («Ventas» is not loaded here).
    const says = entry.provisional || entry.state !== 'archive_only' || entry.reason !== this.kind();
    const state = entry.source_state || entry.state_text;
    const note = entry.source_state && (entry.provisional || entry.state !== 'archive_only') ? entry.state_text : entry.detail;
    return {
      key: `${entry.archive_id}:${entry.row_number}`,
      entry,
      title: entry.document_number || this.copy.row(entry.row_number),
      date: importArchiveDate(entry.entry_date),
      party: entry.third_party || none,
      party_note: entry.content_note ?? '',
      total: entry.total === null ? none : this.currency.format(entry.total),
      state,
      note: says && note !== state ? note : '',
    };
  }
}
