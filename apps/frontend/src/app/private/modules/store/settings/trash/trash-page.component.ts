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
import { type Subscription, firstValueFrom } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { CardComponent } from '../../../../../shared/components/card/card.component';
import { EmptyStateComponent } from '../../../../../shared/components/empty-state/empty-state.component';
import { ListSearchBarComponent } from '../../../../../shared/components/list-search-bar/list-search-bar.component';
import type {
  DropdownAction,
  FilterConfig,
  FilterValues,
} from '../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { PaginationComponent } from '../../../../../shared/components/pagination/pagination.component';
import {
  type ItemListCardConfig,
  ResponsiveDataViewComponent,
  type TableAction,
  type TableColumn,
} from '../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { formatPanelDateTime } from '../../../../../shared/utils/date.util';
import { TrashConfirmModalComponent } from './trash-confirm-modal.component';
import { TrashApi, type TrashItem, type TrashPage, type EmptyTrashResult } from './trash.api';

const PAGE_LIMIT = 20;
/**
 * Something in use may be free once what used it is gone, so emptying looks
 * again while it keeps deleting. A stop for what never gets free.
 */
const MAX_PASSES = 5;

export interface TrashRow extends TrashItem {
  who: string;
  when: string;
}

const elements = (count: number) => (count === 1 ? '1 elemento' : `${count.toLocaleString('es-CO')} elementos`);

const withCount = ({ label, count }: TrashPage['types'][number]) => `${label} (${count.toLocaleString('es-CO')})`;

/** Configuración › Datos › Papelera de reciclaje (QUI-1530). */
@Component({
  selector: 'app-trash-page',
  standalone: true,
  imports: [
    CardComponent,
    EmptyStateComponent,
    ListSearchBarComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    TrashConfirmModalComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block w-full' },
  template: `
    <app-card [responsive]="true" [padding]="false">
      <app-list-search-bar
        offset="header-tabs"
        label="Papelera de reciclaje"
        placeholder="Buscar por nombre..."
        [searchValue]="search()"
        [filters]="filters()"
        [filterValues]="filterValues()"
        [actions]="barActions()"
        (searchChange)="onSearch($event)"
        (filterChange)="onFilter($event)"
        (clearAllFilters)="onFilter({})"
        (actionClick)="onBarAction($event)"
      />

      <div class="px-2 pb-2 pt-3 md:p-4">
        @if (forbidden()) {
          <app-empty-state
            icon="lock"
            title="No tienes permiso para ver la papelera"
            description="Solo el dueño o un administrador puede consultar y eliminar datos definitivamente."
            [showActionButton]="false"
          />
        } @else if (failed()) {
          <app-empty-state
            mode="error"
            icon="alert-circle"
            title="No pudimos abrir la papelera"
            description="Revisa tu conexión e inténtalo de nuevo."
            (retry)="load()"
          />
        } @else if (!loading() && rows().length === 0) {
          @if (filtering()) {
            <app-empty-state
              mode="filtered"
              icon="search"
              title="Nada coincide con tu búsqueda"
              description="Prueba con otro nombre o quita los filtros."
              (clearFilters)="clearAll()"
            />
          } @else {
            <app-empty-state
              icon="trash-2"
              title="La papelera está vacía"
              description="Aquí aparece lo que elimines, como productos y clientes."
              [showActionButton]="false"
            />
          }
        } @else {
          <app-responsive-data-view
            [data]="rows()"
            [columns]="columns()"
            [cardConfig]="cardConfig"
            [actions]="actions"
            [loading]="loading()"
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

    <ng-template #nameCell let-item>
      <span class="block max-w-md break-words">{{ item.name }}</span>
      @if (item.detail) {
        <span class="block text-xs text-text-secondary">{{ item.detail }}</span>
      }
      @if (item.blocked_reason) {
        <span class="block max-w-md whitespace-normal text-xs text-text-secondary">{{ item.blocked_reason }}</span>
      }
    </ng-template>

    @if (toDelete(); as item) {
      <app-trash-confirm-modal
        title="Eliminar definitivamente"
        [message]="'Se eliminará «' + item.name + '» para siempre.'"
        actionText="Eliminar"
        [busy]="working()"
        (confirmed)="deleteOne(item)"
        (closed)="toDelete.set(null)"
      />
    }
    @if (emptying()) {
      <app-trash-confirm-modal
        title="Vaciar la papelera"
        [message]="emptyMessage()"
        [details]="typeCounts()"
        actionText="Vaciar papelera"
        [busy]="working()"
        [progress]="progress()"
        (confirmed)="empty()"
        (closed)="emptying.set(false)"
      />
    }
  `,
})
export class TrashPageComponent {
  private readonly api = inject(TrashApi);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);

  readonly limit = PAGE_LIMIT;
  private readonly items = signal<TrashItem[]>([]);
  private readonly types = signal<TrashPage['types']>([]);
  readonly total = signal(0);
  readonly page = signal(1);
  readonly loading = signal(true);
  readonly failed = signal(false);
  readonly forbidden = signal(false);
  readonly search = signal('');
  readonly filterValues = signal<FilterValues>({});
  readonly toDelete = signal<TrashItem | null>(null);
  readonly emptying = signal(false);
  readonly working = signal(false);
  readonly progress = signal('');

  readonly totalPages = computed(() => Math.ceil(this.total() / PAGE_LIMIT));
  readonly filtering = computed(() => this.search() !== '' || !!this.filterValues()['type']);
  /** What emptying may delete, whatever the filter: without the types that always stay. */
  private readonly removableTypes = computed(() => this.types().filter((type) => !type.always_kept));
  private readonly removable = computed(() => this.removableTypes().reduce((sum, type) => sum + type.count, 0));
  /** The whole bin is on screen and all of it is in use: emptying would delete nothing. */
  private readonly allInUse = computed(
    () =>
      !this.filtering() &&
      this.items().length === this.total() &&
      this.items().every((item) => item.blocked_reason !== null),
  );
  private readonly canDelete = computed(() => this.auth.isOwner() || this.auth.hasPermission('store:trash:delete'));

  readonly rows = computed<TrashRow[]>(() => {
    const tz = this.settings.timezone();
    return this.items().map((item) => ({
      ...item,
      who: item.deleted_by ?? 'Sin registro',
      when: item.deleted_at ? formatPanelDateTime(item.deleted_at, tz) : 'Sin registro',
    }));
  });

  readonly filters = computed<FilterConfig[]>(() => [
    {
      key: 'type',
      label: 'Tipo',
      type: 'select',
      placeholder: 'Todos',
      options: this.types().map((type) => ({ value: type.type, label: withCount(type) })),
    },
  ]);
  readonly barActions = computed<DropdownAction[]>(() =>
    this.canDelete() && this.removable() > 0 && !this.allInUse()
      ? [{ label: 'Vaciar papelera', icon: 'trash-2', action: 'empty', variant: 'destructive' }]
      : [],
  );
  readonly typeCounts = computed(() => this.removableTypes().map(withCount));
  readonly emptyMessage = computed(
    () =>
      `Se eliminará para siempre lo que no esté en uso (hasta ${elements(this.removable())}). ` +
      'También lo archivado: ya no se podrá restaurar. ' +
      'Lo que tenga ventas, facturas u otros registros se conserva' +
      (this.removableTypes().length < this.types().length ? ', y las fotos y videos de la galería también.' : '.'),
  );

  private readonly nameCell = viewChild.required<TemplateRef<unknown>>('nameCell');
  readonly columns = computed<TableColumn[]>(() => [
    { key: 'name', label: 'Nombre', priority: 1, template: this.nameCell() },
    { key: 'type_label', label: 'Tipo', priority: 1 },
    { key: 'who', label: 'Eliminado por', priority: 2 },
    { key: 'when', label: 'Fecha', priority: 1 },
  ]);
  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleTransform: (item: TrashRow) => [item.type_label, item.detail].filter(Boolean).join(' · '),
    noteTransform: (item: TrashRow) => item.blocked_reason ?? '',
    detailKeys: [
      { key: 'who', label: 'Eliminado por', icon: 'user' },
      { key: 'when', label: 'Fecha', icon: 'calendar' },
    ],
  };
  readonly actions: TableAction[] = [
    {
      label: (item: TrashRow) => `Eliminar definitivamente ${item.name}`,
      tooltip: 'Eliminar definitivamente',
      icon: 'trash-2',
      variant: 'danger',
      show: (item: TrashRow) => item.blocked_reason === null && this.canDelete(),
      action: (item: TrashRow) => this.toDelete.set(item),
    },
  ];

  private request: Subscription | null = null;
  private left = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.left = true;
      this.request?.unsubscribe();
    });
    this.load();
  }

  load(): void {
    this.request?.unsubscribe();
    this.loading.set(true);
    this.failed.set(false);
    this.forbidden.set(false);
    this.request = this.api
      .list({
        page: this.page(),
        limit: PAGE_LIMIT,
        search: this.search() || undefined,
        type: (this.filterValues()['type'] as string | null) || undefined,
      })
      .subscribe({
        next: (result) => {
          this.items.set(result.items);
          this.types.set(result.types);
          this.total.set(result.total);
          this.loading.set(false);
          // The last row of the last page was deleted: go to the page that exists.
          if (!result.items.length && result.total > 0 && this.page() > this.totalPages()) this.onPage(this.totalPages());
        },
        error: (err: { status?: number }) => {
          this.loading.set(false);
          if (err?.status === 403) this.forbidden.set(true);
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

  onBarAction(action: string): void {
    if (action === 'empty') this.emptying.set(true);
  }

  async deleteOne(item: TrashItem): Promise<void> {
    if (this.working()) return;
    this.working.set(true);
    try {
      await firstValueFrom(this.api.deleteOne(item));
      this.toast.success('Eliminado definitivamente');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
    this.finish();
  }

  /** The server empties by parts; each answer says where to continue. */
  async empty(): Promise<void> {
    if (this.working()) return;
    this.working.set(true);
    this.progress.set('Vaciando la papelera…');
    let deleted = 0;
    let kept = 0;
    let failed = 0;
    try {
      for (let pass = 0; pass < MAX_PASSES; pass++) {
        const before = deleted;
        let next: string | null = null;
        kept = 0;
        failed = 0;
        do {
          const part: EmptyTrashResult = await firstValueFrom(this.api.empty(next));
          deleted += part.deleted;
          kept += part.kept;
          failed += part.failed;
          next = part.next;
          if (this.left) return;
          this.progress.set(`Vaciando la papelera… ${elements(deleted)}`);
        } while (next);
        if (!(kept + failed) || deleted === before) break;
      }
      const done = deleted ? `Se eliminó para siempre: ${elements(deleted)}.` : '';
      const stayed = kept ? ` Se conservó: ${elements(kept)}.` : '';
      if (failed) this.toast.error(`${done}${stayed} No se pudo eliminar: ${elements(failed)}. Inténtalo de nuevo.`.trim());
      else if (deleted) this.toast.success(done + stayed);
      else this.toast.info('No se eliminó nada: todo lo que queda está en uso.');
    } catch (error) {
      if (this.left) return;
      this.toast.error(
        deleted
          ? `Se eliminó una parte (${elements(deleted)}) y se detuvo. Puedes volver a vaciarla.`
          : parseApiError(error).userMessage,
      );
    }
    this.finish();
  }

  private finish(): void {
    if (this.left) return;
    this.working.set(false);
    this.progress.set('');
    this.toDelete.set(null);
    this.emptying.set(false);
    this.load();
  }
}
