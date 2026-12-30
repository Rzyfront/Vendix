import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { catchError, forkJoin, of } from 'rxjs';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { LearningRoutesService } from '../../../../../../shared/learning-routes/learning-routes.service';
import { LearningPathsService } from '../../learning-paths/services/learning-paths.service';
import { LearningRouteCardComponent } from '../components/route-card.component';
import { routeSections, type RouteSections } from '../state/route-cards';

const EMPTY: RouteSections = { started: [], forYou: [], industry: [], videos: [], others: [] };

/** Ayuda › Rutas de aprendizaje: primero lo empezado, después lo suyo. */
@Component({
  selector: 'app-learning-routes-page',
  standalone: true,
  imports: [EmptyStateComponent, LearningRouteCardComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="mx-auto flex max-w-6xl flex-col gap-8 px-2 py-4 lg:px-4 lg:py-6">
      <header>
        <h2 class="m-0 text-2xl font-bold text-text-primary">Rutas de aprendizaje</h2>
        <p class="m-0 mt-1 text-sm text-text-secondary">
          Presentaciones cortas para aprender Vendix a tu ritmo. Puedes parar y seguir cuando quieras.
        </p>
      </header>

      @if (loading()) {
        <div role="status">
          <span class="sr-only">Cargando las rutas de aprendizaje</span>
          <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-hidden="true">
            @for (placeholder of [1, 2, 3]; track placeholder) {
              <div class="overflow-hidden rounded-2xl border border-border bg-surface motion-safe:animate-pulse">
                <div class="aspect-video bg-text-secondary/10"></div>
                <div class="flex flex-col gap-2 p-4">
                  <div class="h-4 w-3/4 rounded-full bg-text-secondary/15"></div>
                  <div class="h-3 w-1/2 rounded-full bg-text-secondary/10"></div>
                </div>
              </div>
            }
          </div>
        </div>
      } @else if (failed()) {
        <app-empty-state
          mode="error"
          title="No pudimos cargar las rutas"
          description="Revisa tu conexión e inténtalo de nuevo."
          (retry)="load()"
        />
      } @else {
        @for (group of groups(); track group.title) {
          <section [attr.aria-labelledby]="group.id">
            <h3 class="m-0 mb-3 text-lg font-bold text-text-primary" [id]="group.id">{{ group.title }}</h3>
            <ul class="m-0 grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
              @for (card of group.cards; track card.id) {
                <li><app-learning-route-card [card]="card" /></li>
              }
            </ul>
          </section>
        } @empty {
          <app-empty-state
            icon="book-open"
            [title]="sections().others.length ? 'Todavía no hay rutas para tu industria' : 'Pronto habrá rutas aquí'"
            [description]="sections().others.length ? 'Mientras tanto puedes ver las de otros negocios.' : 'Estamos preparando presentaciones cortas para que aprendas Vendix.'"
            [showActionButton]="false"
          />
        }
        @if (sections().others.length && !showAll()) {
          <button
            type="button"
            class="inline-flex h-11 items-center self-center rounded-xl border border-primary/25 bg-primary/10 px-5 text-sm font-semibold text-primary-on-tint transition hover:bg-primary/15 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            data-testid="show-all-routes"
            (click)="showAll.set(true)"
          >
            Ver todas las rutas
          </button>
        }
      }
    </div>
  `,
})
export class LearningRoutesPage {
  private readonly routes = inject(LearningRoutesService);
  private readonly paths = inject(LearningPathsService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly loading = signal(true);
  protected readonly failed = signal(false);
  protected readonly showAll = signal(false);
  protected readonly sections = signal<RouteSections>(EMPTY);

  protected readonly groups = computed(() => {
    const { started, forYou, industry, videos, others } = this.sections();
    return [
      { id: 'routes-started', title: 'Continúa donde ibas', cards: started },
      { id: 'routes-for-you', title: 'Para ti', cards: forYou },
      { id: 'routes-industry', title: 'De tu industria', cards: industry },
      { id: 'routes-videos', title: 'En video', cards: videos },
      { id: 'routes-others', title: 'Otras rutas', cards: this.showAll() ? others : [] },
    ].filter((group) => group.cards.length);
  });

  constructor() {
    this.load();
  }

  protected load(): void {
    this.loading.set(true);
    this.failed.set(false);
    forkJoin({
      list: this.routes.list(),
      // Las series anteriores acompañan: si fallan, las rutas se ven igual.
      series: this.paths.list().pipe(catchError(() => of([]))),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ list, series }) => {
          this.sections.set(routeSections(list, series ?? []));
          this.loading.set(false);
        },
        error: () => {
          this.failed.set(true);
          this.loading.set(false);
        },
      });
  }
}
