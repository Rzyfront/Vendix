import { CdkDrag, CdkDragDrop, CdkDropList } from '@angular/cdk/drag-drop';
import { ChangeDetectionStrategy, Component, computed, inject, output, signal } from '@angular/core';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import {
  LEARNING_LIMITS,
  type LearningSlideInput,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { slideAudio } from '../state/learning-route-doc';
import { LearningRouteEditorStore } from '../state/learning-route-editor.store';
import { ICON_BUTTON_CLASS } from './learning-field';
import { LearningSlideCanvasComponent } from './learning-slide-canvas.component';

/**
 * Las diapositivas de la ruta: ordenar arrastrando o con los botones, duplicar y
 * quitar. Columna en computador, tira horizontal en pantallas angostas.
 */
@Component({
  selector: 'app-learning-slide-strip',
  standalone: true,
  imports: [CdkDrag, CdkDropList, IconComponent, LearningSlideCanvasComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <nav aria-label="Diapositivas" class="flex flex-col gap-2">
      <ol
        cdkDropList
        [cdkDropListOrientation]="'mixed'"
        class="strip flex gap-3 overflow-x-auto p-1 xl:flex-col xl:overflow-y-auto xl:overflow-x-hidden"
        (cdkDropListDropped)="onDrop($event)"
        data-testid="slide-strip"
      >
        @for (slide of store.slides(); track slide.key; let index = $index) {
          @let active = slide.key === store.selectedKey();
          <li cdkDrag [cdkDragStartDelay]="dragDelay" class="w-36 shrink-0 xl:w-full" [attr.data-testid]="'slide-' + index">
            <button
              type="button"
              class="relative block w-full rounded-md border-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              [class.border-primary]="active"
              [class.border-transparent]="!active"
              [attr.aria-current]="active ? 'true' : null"
              [attr.aria-label]="'Diapositiva ' + (index + 1) + ': ' + (slide.title || 'sin nombre')"
              (click)="store.select(slide.key)"
            >
              <app-learning-slide-canvas aria-hidden="true" [slide]="slide" [media]="store.media()" />
              <span class="absolute bottom-1 right-1 flex gap-1" aria-hidden="true">
                @if (audioOf(slide) !== 'none') {
                  <span
                    class="inline-flex h-6 w-6 items-center justify-center rounded-md border border-border bg-surface"
                    [class.text-warning]="audioOf(slide) === 'outdated'"
                    [class.text-primary]="audioOf(slide) === 'current'"
                  >
                    <app-icon [name]="audioOf(slide) === 'outdated' ? 'alert-triangle' : 'volume-2'" [size]="12" />
                  </span>
                }
                <span class="inline-flex h-6 w-6 items-center justify-center rounded-md border border-border bg-surface text-text-primary">
                  <app-icon [name]="slide.kind === 'video' ? 'video' : 'image'" [size]="12" />
                </span>
              </span>
            </button>
            <div class="mt-1 flex items-center gap-1 text-xs text-text-primary">
              <span class="shrink-0 font-bold">{{ index + 1 }}</span>
              <span class="min-w-0 flex-1 truncate" [title]="slide.title">{{ slide.title || 'Sin nombre' }}</span>
              @if (withIssues().has(slide.key)) {
                <app-icon name="alert-triangle" [size]="12" class="shrink-0 text-warning" />
                <span class="sr-only">Falta algo para publicar</span>
              }
            </div>
            @if (active) {
              <div class="flex items-center justify-between" role="group" [attr.aria-label]="'Acciones de la diapositiva ' + (index + 1)">
                <button type="button" [class]="iconButton" aria-label="Mover antes" title="Mover antes" [disabled]="index === 0" (click)="store.moveSlide(index, index - 1)">
                  <app-icon name="arrow-up" [size]="14" />
                </button>
                <button type="button" [class]="iconButton" aria-label="Mover después" title="Mover después" [disabled]="index === store.slides().length - 1" (click)="store.moveSlide(index, index + 1)">
                  <app-icon name="arrow-down" [size]="14" />
                </button>
                <button type="button" [class]="iconButton" aria-label="Duplicar diapositiva" title="Duplicar" data-testid="slide-duplicate" [disabled]="full()" (click)="store.duplicateSlide(slide.key)">
                  <app-icon name="copy" [size]="14" />
                </button>
                <button type="button" [class]="iconButton" aria-label="Quitar diapositiva" title="Quitar" data-testid="slide-remove" (click)="remove(slide.key)">
                  <app-icon name="trash-2" [size]="14" class="text-error" />
                </button>
              </div>
            }
          </li>
        } @empty {
          <li class="w-full py-3 text-center text-xs text-text-primary">Aún no hay diapositivas.</li>
        }
      </ol>
      <div class="grid grid-cols-2 gap-2 xl:grid-cols-1">
        <button type="button" [class]="addButton" data-testid="add-text-slide" [disabled]="full()" (click)="addText.emit()">
          <app-icon name="plus" [size]="14" /> Diapositiva
        </button>
        <button type="button" [class]="addButton" data-testid="add-video-slide" [disabled]="full()" (click)="addVideo.emit()">
          <app-icon name="video" [size]="14" /> Video
        </button>
      </div>
      @if (full()) {
        <p class="text-xs text-text-primary">Una ruta admite hasta {{ max }} diapositivas.</p>
      }
      <p class="sr-only" role="status">{{ notice() }}</p>
    </nav>
  `,
  styles: `
    .strip { scrollbar-width: thin; }
    @media (min-width: 1280px) { .strip { max-height: calc(100vh - 20rem); } }
    .cdk-drag-placeholder { opacity: 0.35; }
    .cdk-drag-preview { list-style: none; }
  `,
})
export class LearningSlideStripComponent {
  protected readonly store = inject(LearningRouteEditorStore);
  readonly addText = output<void>();
  readonly addVideo = output<void>();

  protected readonly iconButton = ICON_BUTTON_CLASS;
  protected readonly addButton =
    'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-dashed border-primary/25 bg-surface px-3 text-xs font-semibold text-primary-on-tint transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50';
  /** Con el dedo, un toque corto desplaza la tira y uno largo arrastra. */
  protected readonly dragDelay = { touch: 250, mouse: 0 };
  protected readonly max = LEARNING_LIMITS.slides;
  protected readonly full = computed(() => this.store.slides().length >= LEARNING_LIMITS.slides);
  protected readonly withIssues = computed(() => new Set(this.store.issues().map((issue) => issue.slide_key)));
  protected readonly notice = signal('');

  protected audioOf(slide: LearningSlideInput) {
    return slideAudio(slide, this.store.media().audio).state;
  }

  protected onDrop(event: CdkDragDrop<unknown>): void {
    this.store.moveSlide(event.previousIndex, event.currentIndex);
  }

  protected remove(key: string): void {
    this.store.removeSlide(key);
    this.notice.set('Diapositiva quitada. Puedes recuperarla con Deshacer.');
  }
}
