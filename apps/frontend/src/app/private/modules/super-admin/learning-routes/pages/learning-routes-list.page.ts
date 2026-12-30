import { ChangeDetectionStrategy, Component, computed, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { Subject, catchError, firstValueFrom, map, of, switchMap } from 'rxjs';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../../shared/components/card/card.component';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { EmptyStateComponent } from '../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ListSearchBarComponent } from '../../../../../shared/components/list-search-bar/list-search-bar.component';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { PaginationComponent } from '../../../../../shared/components/pagination/pagination.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { INDUSTRY_OPTIONS } from '../../../../../shared/constants/industry-modules.constant';
import { LearningCommunityAdminService } from '../../../../../shared/learning-routes/community/learning-community-admin.service';
import {
  LearningRoutesAdminService,
  type LearningRouteFilters,
} from '../../../../../shared/learning-routes/learning-routes-admin.service';
import {
  LEARNING_INDUSTRIES,
  LEARNING_ROLES,
  type LearningRouteListItem,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import {
  TemplateCardComponent,
  type TemplateCardAction,
  type TemplateCardBadge,
} from '../../../store/settings/templates/shared/template-card.component';
import { TemplateCardsSkeletonComponent } from '../../../store/settings/templates/shared/template-cards-skeleton.component';
import { formatTemplateDate } from '../../../store/settings/templates/shared/templates-ui';
import { LearningRouteGalleryComponent } from '../components/learning-route-gallery.component';
import { LEARNING_ROUTES_URL, durationLabel, industryLabel, roleLabel } from '../state/learning-route-doc';

const PAGE_SIZE = 12;
const FILTERS: FilterConfig[] = [
  {
    key: 'status',
    label: 'Estado',
    type: 'select',
    placeholder: 'Todos',
    options: [
      { value: '', label: 'Todos' },
      { value: 'draft', label: 'Borrador' },
      { value: 'published', label: 'Publicada' },
    ],
  },
  {
    key: 'industry',
    label: 'Industria',
    type: 'select',
    placeholder: 'Todas',
    options: [{ value: '', label: 'Todas' }, ...INDUSTRY_OPTIONS.map(({ value, label }) => ({ value, label }))],
  },
  {
    key: 'role',
    label: 'Rol',
    type: 'select',
    placeholder: 'Todos',
    options: [{ value: '', label: 'Todos' }, ...LEARNING_ROLES.map(({ key, label }) => ({ value: key, label }))],
  },
];
const EDIT: TemplateCardAction = { id: 'edit', label: 'Editar', icon: 'pencil' };

/** QUI-1503 · Rutas de aprendizaje que arma el equipo de Vendix, con sus borradores. */
@Component({
  selector: 'app-learning-routes-list-page',
  standalone: true,
  imports: [
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    LearningRouteGalleryComponent,
    ListSearchBarComponent,
    PaginationComponent,
    RouterLink,
    TemplateCardComponent,
    TemplateCardsSkeletonComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="w-full" aria-label="Rutas de aprendizaje">
      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <app-list-search-bar
          offset="top"
          label="Rutas de aprendizaje"
          placeholder="Buscar por nombre..."
          triggerLabel="Filtros"
          triggerIcon="filter"
          [filters]="filters"
          [filterValues]="filterValues()"
          (searchChange)="onSearch($event)"
          (filterChange)="onFilters($event)"
          (clearAllFilters)="onFilters({})"
        >
          <app-button barEnd variant="primary" [iconOnlyMobile]="true" ariaLabel="Nueva ruta" data-testid="new-route" (clicked)="galleryOpen.set(true)">
            <app-icon slot="icon" name="plus" [size]="16" />
            Nueva ruta
          </app-button>
        </app-list-search-bar>

        <div class="flex flex-col gap-4 px-2 pb-2 pt-3 md:p-4">
          @if (questions(); as count) {
            <a
              class="flex min-h-10 items-center gap-2 rounded-xl bg-primary/10 px-3 py-2 text-sm text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              data-testid="new-questions"
              [routerLink]="questionsUrl"
            >
              <app-icon name="help-circle" [size]="16" class="shrink-0" />
              <span class="min-w-0 flex-1">{{ count === 1 ? 'Hay 1 pregunta nueva' : 'Hay ' + count + ' preguntas nuevas' }} por responder</span>
              <app-icon name="chevron-right" [size]="16" class="shrink-0" />
            </a>
          }
          @if (loading()) {
            <app-template-cards-skeleton [count]="4" />
          } @else if (error()) {
            <app-empty-state mode="error" icon="alert-triangle" title="No pudimos cargar las rutas" [description]="error()" [showActionButton]="false" (retry)="load()" />
          } @else if (!rows().length) {
            @if (filtered()) {
              <app-empty-state mode="filtered" icon="search-x" title="Sin resultados" description="Ninguna ruta coincide con la búsqueda o los filtros." [showActionButton]="false" (clearFilters)="clear()" />
            } @else {
              <app-empty-state icon="book-open" title="Crea la primera ruta" description="Presentaciones cortas con voz, imágenes y videos para que cada persona aprenda lo de su trabajo." actionButtonText="Nueva ruta" actionButtonIcon="plus" (actionClick)="galleryOpen.set(true)" />
            }
          } @else {
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" data-testid="routes-grid">
              @for (row of rows(); track row.id) {
                <app-template-card
                  [cardId]="'' + row.id"
                  [title]="row.title"
                  [subtitle]="sizeOf(row)"
                  [note]="row.summary"
                  [footer]="footerOf(row)"
                  [badges]="badgesOf(row)"
                  [primaryAction]="edit"
                  [menuActions]="menuOf(row)"
                  (opened)="open(row.id)"
                  (actionClicked)="onAction(row, $event)"
                >
                  @if (row.thumbnail_url) {
                    <img cardThumbnail class="h-full w-full object-cover" [src]="row.thumbnail_url" alt="" loading="lazy" />
                  } @else {
                    <span cardThumbnail class="flex h-full items-center justify-center bg-primary/10 text-primary">
                      <app-icon name="book-open" [size]="28" />
                    </span>
                  }
                </app-template-card>
              }
            </div>
            @if (totalPages() > 1) {
              <app-pagination [currentPage]="page()" [totalPages]="totalPages()" [total]="total()" [limit]="pageSize" infoStyle="range" (pageChange)="onPage($event)" />
            }
          }
        </div>
      </app-card>
    </section>
    <app-learning-route-gallery [(isOpen)]="galleryOpen" [busy]="busy()" (chosen)="create($event)" />
  `,
})
export class LearningRoutesListPage {
  private readonly api = inject(LearningRoutesAdminService);
  private readonly community = inject(LearningCommunityAdminService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly searchBar = viewChild(ListSearchBarComponent);

  protected readonly questionsUrl = `${LEARNING_ROUTES_URL}/questions`;
  protected readonly questions = computed(() => this.community.summary()?.pending ?? 0);
  protected readonly filters = FILTERS;
  protected readonly edit = EDIT;
  protected readonly pageSize = PAGE_SIZE;
  protected readonly rows = signal<LearningRouteListItem[]>([]);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly search = signal('');
  protected readonly filterValues = signal<FilterValues>({});
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly galleryOpen = signal(false);
  protected readonly totalPages = computed(() => Math.ceil(this.total() / PAGE_SIZE));
  protected readonly filtered = computed(
    () => !!this.search().trim() || Object.values(this.filterValues()).some((value) => !!value),
  );
  /** Una consulta nueva cancela la anterior: la lista nunca muestra un filtro viejo. */
  private readonly requests = new Subject<void>();

  constructor() {
    this.requests
      .pipe(
        switchMap(() =>
          this.api.list(this.query()).pipe(
            map((page) => ({ ...page, error: null as string | null })),
            catchError((error: unknown) => of({ data: [], total: 0, error: parseApiError(error).userMessage })),
          ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe(({ data, total, error }) => {
        // Despublicar o filtrar puede dejar la página pedida después de la última.
        const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
        if (!error && this.page() > lastPage) {
          this.onPage(lastPage);
          return;
        }
        this.rows.set(data);
        this.total.set(total);
        this.error.set(error);
        this.loading.set(false);
      });
    this.load();
    // Sin contador la lista sigue sirviendo; el menú lo vuelve a pedir.
    this.community.loadSummary().pipe(takeUntilDestroyed()).subscribe({ error: () => undefined });
  }

  protected load(silent = false): void {
    if (!silent) this.loading.set(true);
    this.requests.next();
  }

  private query(): LearningRouteFilters {
    const { status, industry, role } = this.filterValues();
    return {
      page: this.page(),
      limit: PAGE_SIZE,
      search: this.search().trim(),
      status: status === 'draft' || status === 'published' ? status : undefined,
      industry: LEARNING_INDUSTRIES.find((item) => item === industry),
      role: LEARNING_ROLES.find((item) => item.key === role)?.key,
    };
  }

  protected onSearch(term: string): void {
    this.search.set(term);
    this.onPage(1);
  }

  protected onFilters(values: FilterValues): void {
    this.filterValues.set(values);
    this.onPage(1);
  }

  protected clear(): void {
    this.filterValues.set({});
    this.search.set('');
    this.searchBar()?.clearSearch();
    this.onPage(1);
  }

  protected onPage(page: number): void {
    this.page.set(page);
    this.load();
  }

  protected sizeOf(row: LearningRouteListItem): string {
    const slides = row.slide_count === 1 ? '1 diapositiva' : `${row.slide_count} diapositivas`;
    return row.slide_count ? `${slides} · ${durationLabel(row.duration_seconds)}` : slides;
  }

  protected footerOf(row: LearningRouteListItem): string {
    const { average, count } = row.rating;
    return average === null
      ? formatTemplateDate(row.updated_at)
      : `★ ${average.toLocaleString('es-CO')} (${count.toLocaleString('es-CO')})`;
  }

  protected badgesOf(row: LearningRouteListItem): TemplateCardBadge[] {
    return [
      row.status === 'published' ? { label: 'Publicada', variant: 'success' } : { label: 'Borrador', variant: 'neutral' },
      ...(row.has_unpublished_changes ? [{ label: 'Cambios sin publicar', variant: 'warning' as const }] : []),
      ...row.industries.map((industry) => ({ label: industryLabel(industry), variant: 'info' as const })),
      ...row.roles.map((role) => ({ label: roleLabel(role), variant: 'neutral' as const })),
    ];
  }

  protected menuOf(row: LearningRouteListItem): TemplateCardAction[] {
    return [
      { id: 'duplicate', label: 'Duplicar', icon: 'copy' },
      ...(row.status === 'published' ? [{ id: 'unpublish', label: 'Despublicar', icon: 'eye-off', danger: true }] : []),
    ];
  }

  protected open(id: number, starter?: string): void {
    void this.router.navigate([LEARNING_ROUTES_URL, id], starter ? { queryParams: { inicio: starter } } : {});
  }

  protected onAction(row: LearningRouteListItem, action: string): void {
    if (action === 'edit') this.open(row.id);
    else if (action === 'duplicate')
      void this.change(async () => {
        await firstValueFrom(this.api.duplicate(row.id));
        this.toast.success('Ruta duplicada como borrador.');
      });
    else if (action === 'unpublish') void this.unpublish(row);
  }

  protected async create(choice: { title: string; starter: string }): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const route = await firstValueFrom(this.api.create(choice.title));
      this.galleryOpen.set(false);
      this.open(route.id, choice.starter);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  private async unpublish(row: LearningRouteListItem): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Despublicar la ruta',
      message: `Las tiendas dejan de ver «${row.title}». El borrador, el historial y el avance de las personas se conservan.`,
      confirmText: 'Despublicar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    await this.change(async () => {
      await firstValueFrom(this.api.unpublish(row.id));
      this.toast.success('Ruta despublicada.');
    });
  }

  private async change(run: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await run();
      this.load(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }
}
