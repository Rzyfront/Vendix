import { ChangeDetectionStrategy, Component, computed, effect, inject, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, map, of, switchMap } from 'rxjs';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { EmptyStateComponent } from '../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { InputsearchComponent } from '../../../../../shared/components/inputsearch/inputsearch.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { PaginationComponent } from '../../../../../shared/components/pagination/pagination.component';
import type { LearningVideo } from '../../../../../shared/learning-routes/learning-routes.contract';
import type { Video } from '../../../store/help/video-library/models/video.model';
import { VideoLibraryAdminService } from '../../video-library/services/video-library-admin.service';
import { clockLabel } from '../state/learning-route-doc';

const PAGE_SIZE = 12;

/** Videos publicados de la biblioteca de capacitación. Los borradores no aparecen. */
@Component({
  selector: 'app-learning-video-picker',
  standalone: true,
  imports: [EmptyStateComponent, FormsModule, IconComponent, InputsearchComponent, ModalComponent, PaginationComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Escoge un video"
      subtitle="Solo aparecen los videos publicados en la biblioteca"
      size="lg"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        <div class="flex min-h-80 flex-col gap-4">
          <app-inputsearch placeholder="Buscar video..." ariaLabel="Buscar video" [ngModel]="search()" (searchChange)="onSearch($event)" />
          @if (error()) {
            <app-empty-state size="sm" mode="error" icon="alert-triangle" title="No pudimos cargar los videos" [description]="error()" [showActionButton]="false" (retry)="request()" />
          } @else if (loading()) {
            <div class="grid grid-cols-2 gap-3 md:grid-cols-3" role="status" aria-label="Cargando videos">
              @for (item of skeleton; track item) {
                <div class="aspect-video animate-pulse rounded-2xl bg-surface-secondary"></div>
              }
            </div>
          } @else if (!videos().length) {
            <app-empty-state
              size="sm"
              icon="video"
              [title]="search() ? 'Sin resultados' : 'Aún no hay videos publicados'"
              [description]="search() ? 'Ningún video publicado coincide con la búsqueda.' : 'Publica uno en Biblioteca de Videos y aparecerá aquí.'"
              [showActionButton]="false"
            />
          } @else {
            <ul class="grid grid-cols-2 gap-3 md:grid-cols-3">
              @for (video of videos(); track video.id) {
                <li>
                  <button
                    type="button"
                    class="flex h-full w-full flex-col overflow-hidden rounded-2xl border border-border bg-surface text-left transition hover:border-primary hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    [attr.data-testid]="'video-' + video.id"
                    (click)="pick(video)"
                  >
                    <span class="relative block aspect-video w-full bg-surface-secondary">
                      @if (video.thumbnail_url) {
                        <img class="h-full w-full object-cover" [src]="video.thumbnail_url" alt="" loading="lazy" />
                      } @else {
                        <span class="flex h-full items-center justify-center text-text-primary"><app-icon name="video" [size]="20" /></span>
                      }
                      <span class="absolute bottom-1 right-1 rounded-md bg-surface px-1.5 text-xs font-bold text-text-primary">{{ clock(video.duration_seconds) }}</span>
                    </span>
                    <span class="flex flex-col gap-0.5 p-2">
                      <span class="line-clamp-2 text-sm font-semibold text-text-primary">{{ video.title }}</span>
                      <span class="truncate text-xs text-text-primary">{{ video.category.name }}</span>
                    </span>
                  </button>
                </li>
              }
            </ul>
            @if (totalPages() > 1) {
              <app-pagination [currentPage]="page()" [totalPages]="totalPages()" [total]="total()" [limit]="pageSize" infoStyle="range" (pageChange)="onPage($event)" />
            }
          }
        </div>
      }
    </app-modal>
  `,
})
export class LearningVideoPickerComponent {
  private readonly library = inject(VideoLibraryAdminService);
  readonly isOpen = model(false);
  readonly picked = output<LearningVideo>();

  protected readonly clock = clockLabel;
  protected readonly pageSize = PAGE_SIZE;
  protected readonly skeleton = [1, 2, 3, 4, 5, 6];
  protected readonly search = signal('');
  protected readonly page = signal(1);
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly videos = signal<Video[]>([]);
  protected readonly total = signal(0);
  protected readonly totalPages = computed(() => Math.ceil(this.total() / PAGE_SIZE));
  /** Una búsqueda nueva cancela la anterior. */
  private readonly requests = new Subject<void>();

  constructor() {
    this.requests
      .pipe(
        switchMap(() =>
          this.library
            .getVideos({ status: 'PUBLISHED', page: this.page(), limit: PAGE_SIZE, search: this.search() || undefined })
            .pipe(
              map((response) => ({ videos: response.data, total: response.meta.total, error: '' })),
              catchError((error: unknown) => of({ videos: [], total: 0, error: parseApiError(error).userMessage })),
            ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe((result) => {
        this.videos.set(result.videos);
        this.total.set(result.total);
        this.error.set(result.error);
        this.loading.set(false);
      });
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => {
        this.search.set('');
        this.page.set(1);
        this.request();
      });
    });
  }

  protected request(): void {
    this.loading.set(true);
    this.error.set('');
    this.requests.next();
  }

  protected onSearch(term: string): void {
    if (term === this.search()) return;
    this.search.set(term);
    this.page.set(1);
    this.request();
  }

  protected onPage(page: number): void {
    this.page.set(page);
    this.request();
  }

  protected pick(video: Video): void {
    this.picked.emit({
      id: video.id,
      title: video.title,
      video_url: video.video_url,
      video_source: video.video_source,
      external_id: video.external_id ?? null,
      duration_seconds: video.duration_seconds,
      thumbnail_url: video.thumbnail_url ?? null,
    });
    this.isOpen.set(false);
  }
}
