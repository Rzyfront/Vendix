import { CdkDrag, CdkDragDrop, CdkDragHandle, CdkDropList } from '@angular/cdk/drag-drop';
import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import type {
  LearningBlock,
  LearningBlockType,
  LearningSlideInput,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { LearningVideoComponent } from '../../../store/help/learning-routes/components/learning-video.component';
import { BLOCK_LABELS, clockLabel, type RouteMedia } from '../state/learning-route-doc';
import { IDLE_PLAYBACK, type SlidePlayback, type SlideVideoEvent } from '../state/learning-route-playback';
import { LearningSlideBlockComponent, type BlockChange } from './learning-slide-block.component';

/** Id con el que la paleta de bloques encuentra el lienzo. */
export const CANVAS_DROP_ID = 'learning-canvas-blocks';

/**
 * Una diapositiva tal como se ve. El mismo dibujo sirve para editar, para la vista
 * previa y para las miniaturas: todo mide en proporción al ancho (`--ls-u` es un
 * pixel de un lienzo de 1280, o de 600 en celular, donde siempre hay una columna).
 */
@Component({
  selector: 'app-learning-slide-canvas',
  standalone: true,
  imports: [CdkDrag, CdkDragHandle, CdkDropList, IconComponent, LearningSlideBlockComponent, LearningVideoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let item = slide();
    @let edit = mode() === 'edit';
    <div
      class="ls-slide"
      [attr.data-theme-key]="item.content.theme"
      [attr.data-layout]="layout()"
      [attr.data-device]="device()"
      [attr.data-mode]="mode()"
      [attr.data-effect]="mode() === 'play' ? item.effect : null"
      [class.ls-has-media]="hasMedia()"
      (click)="blockSelected.emit(null)"
    >
      @if (hasMedia()) {
        <div class="ls-media">
          @if (item.kind === 'video') {
            @if (video(); as clip) {
              @if (mode() === 'play') {
                <app-learning-video
                  class="ls-player"
                  [video]="clip"
                  [turn]="playback().videoId === clip.id"
                  [playing]="playback().playing"
                  [cue]="playback().cue"
                  (ended)="videoEvent.emit({ id: clip.id, type: 'ended' })"
                  (failed)="videoEvent.emit({ id: clip.id, type: 'failed' })"
                  (requested)="videoEvent.emit({ id: clip.id, type: 'requested' })"
                  (playingChange)="videoEvent.emit({ id: clip.id, type: $event ? 'playing' : 'paused' })"
                />
              } @else {
                @if (clip.thumbnail_url) {
                  <img class="ls-photo" [src]="clip.thumbnail_url" alt="" draggable="false" />
                }
                <span class="ls-play"><app-icon name="play" size="1em" /></span>
                <span class="ls-caption">{{ clip.title }} · {{ clock(clip.duration_seconds) }}</span>
              }
            } @else {
              <div class="ls-empty">
                <app-icon name="video" size="1.6em" />
                <span>{{ item.video_id ? 'Este video ya no está publicado' : 'Sin video' }}</span>
              </div>
            }
          } @else if (image(); as url) {
            <img class="ls-photo" [src]="url" [alt]="item.image_alt" draggable="false" />
          } @else {
            <div class="ls-empty">
              <app-icon name="image" size="1.6em" />
              <span>{{ item.image_key ? 'Cargando la imagen' : 'Sin imagen' }}</span>
            </div>
          }
          @if (edit) {
            <button type="button" class="ls-media-button" data-testid="slide-media" (click)="onMedia($event)">
              <app-icon [name]="item.kind === 'video' ? 'video' : 'image'" [size]="14" />
              {{ mediaAction() }}
            </button>
          }
        </div>
      }

      @if (edit) {
        <div
          class="ls-body"
          cdkDropList
          [id]="dropId"
          [cdkDropListData]="item.content.blocks"
          (cdkDropListDropped)="onDrop($event)"
          data-testid="slide-blocks"
        >
          @for (block of item.content.blocks; track block.id; let index = $index) {
            <div
              cdkDrag
              class="ls-block"
              [class.ls-selected]="block.id === selectedBlockId()"
              [attr.data-testid]="'block-' + block.type"
              (click)="select($event, block.id)"
              (focusin)="blockSelected.emit(block.id)"
            >
              <button
                type="button"
                cdkDragHandle
                class="ls-handle"
                [attr.aria-label]="labels[block.type] + ': arrastrar, o mover con las flechas'"
                (keydown.arrowUp)="onArrow($event, index, -1)"
                (keydown.arrowDown)="onArrow($event, index, 1)"
              >
                <app-icon name="grip-vertical" [size]="14" />
              </button>
              <app-learning-slide-block
                mode="edit"
                [block]="block"
                [media]="media()"
                (changed)="blockChanged.emit($event)"
              />
            </div>
          } @empty {
            <p class="ls-hint">Arrastra un bloque hasta aquí</p>
          }
        </div>
      } @else {
        <div class="ls-body">
          @for (block of shownBlocks(); track block.id) {
            <app-learning-slide-block
              [mode]="mode()"
              [block]="block"
              [media]="media()"
              [playback]="playback()"
              (next)="next.emit()"
              (videoEvent)="videoEvent.emit($event)"
            />
          }
        </div>
      }
    </div>
  `,
  styles: `
    :host { display: block; container-type: inline-size; }
    .ls-slide {
      --ls-u: calc(100cqw / 1280);
      --ls-bg: var(--color-surface);
      --ls-ink: var(--color-text-primary);
      --ls-accent: var(--color-primary-on-tint);
      --ls-muted: color-mix(in srgb, var(--ls-ink) 72%, var(--ls-bg));
      --ls-button: var(--color-primary-on-tint);
      --ls-on-button: var(--color-surface);
      --ls-scrim: color-mix(in srgb, black 62%, transparent);
      --ls-on-scrim: white;
      position: relative;
      display: grid;
      min-height: calc(720 * var(--ls-u));
      overflow: hidden;
      border-radius: var(--radius-xl);
      background: var(--ls-bg);
      color: var(--ls-ink);
    }
    /* El oscuro y el de marca se oscurecen: así el texto claro se lee con cualquier marca y tema. */
    .ls-slide[data-theme-key='brand_dark'] {
      --ls-bg: color-mix(in srgb, var(--color-secondary) 60%, black);
      --ls-ink: white;
      --ls-accent: color-mix(in srgb, var(--color-primary) 65%, white);
      --ls-button: var(--ls-accent);
      --ls-on-button: var(--ls-bg);
    }
    .ls-slide[data-theme-key='brand'] {
      --ls-bg: color-mix(in srgb, var(--color-primary) 52%, black);
      --ls-ink: white;
      --ls-accent: color-mix(in srgb, var(--color-primary) 30%, white);
      --ls-button: white;
      --ls-on-button: var(--ls-bg);
    }
    .ls-slide[data-theme-key='accent'] { --ls-bg: var(--color-primary-100); }

    .ls-body {
      position: relative;
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: calc(22 * var(--ls-u));
      min-width: 0;
      padding: calc(64 * var(--ls-u)) calc(56 * var(--ls-u));
    }
    .ls-media { position: relative; min-width: 0; min-height: 0; overflow: hidden; background: color-mix(in srgb, var(--ls-ink) 10%, var(--ls-bg)); }
    .ls-photo { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .ls-player { position: absolute; inset: 0; margin: auto; display: block; height: fit-content; }
    .ls-empty {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.5em;
      color: var(--ls-ink);
      font-size: calc(24 * var(--ls-u));
      text-align: center;
    }
    .ls-play {
      position: absolute;
      inset: 0;
      margin: auto;
      display: grid;
      place-items: center;
      width: calc(110 * var(--ls-u));
      height: calc(110 * var(--ls-u));
      border-radius: 9999px;
      background: var(--ls-scrim);
      color: var(--ls-on-scrim);
      font-size: calc(44 * var(--ls-u));
    }
    .ls-caption {
      position: absolute;
      inset: auto 0 0;
      padding: 0.5em 0.9em;
      overflow: hidden;
      background: var(--ls-scrim);
      color: var(--ls-on-scrim);
      font-size: calc(22 * var(--ls-u));
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .ls-has-media[data-layout='image_right'] { grid-template-columns: 1fr 1fr; }
    .ls-has-media[data-layout='image_right'] .ls-media { order: 2; }
    .ls-has-media[data-layout='image_left'] { grid-template-columns: 1fr 1fr; }
    .ls-has-media[data-layout='image_top'] { grid-template-rows: calc(400 * var(--ls-u)) 1fr; }
    .ls-has-media[data-layout='image_top'] .ls-body { padding-block: calc(36 * var(--ls-u)); }
    .ls-has-media[data-layout='image_full'] {
      --ls-ink: white;
      --ls-muted: color-mix(in srgb, white 80%, black);
      --ls-accent: color-mix(in srgb, var(--color-primary) 45%, white);
    }
    .ls-has-media[data-layout='image_full'] .ls-media { position: absolute; inset: 0; }
    .ls-has-media[data-layout='image_full'] .ls-media::after { content: ''; position: absolute; inset: 0; background: var(--ls-scrim); }
    .ls-has-media[data-layout='image_full'] .ls-media-button { z-index: 2; }

    .ls-slide[data-device='mobile'] { --ls-u: calc(100cqw / 600); min-height: calc(1000 * var(--ls-u)); }
    .ls-slide[data-device='mobile'] .ls-body { padding: calc(44 * var(--ls-u)) calc(40 * var(--ls-u)); }
    .ls-has-media[data-device='mobile']:not([data-layout='image_full']) {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: calc(400 * var(--ls-u)) 1fr;
    }
    .ls-has-media[data-device='mobile'] .ls-media { order: 0; }

    .ls-slide[data-mode='thumb'] { height: calc(720 * var(--ls-u)); border-radius: var(--radius-icon); pointer-events: none; }

    .ls-media-button {
      position: absolute;
      top: 0.75rem;
      right: 0.75rem;
      display: inline-flex;
      align-items: center;
      gap: 0.375rem;
      min-height: 2.25rem;
      padding: 0 0.75rem;
      border: 1px solid var(--color-border);
      border-radius: var(--radius-lg);
      background: var(--color-surface);
      color: var(--color-text-primary);
      font-size: var(--fs-xs);
      font-weight: var(--fw-semibold);
    }
    .ls-block {
      position: relative;
      border-radius: var(--radius-md);
      outline: 2px solid transparent;
      outline-offset: 4px;
    }
    .ls-block:hover { outline-color: color-mix(in srgb, var(--ls-accent) 45%, transparent); }
    .ls-block.ls-selected { outline-color: var(--ls-accent); }
    .ls-handle {
      position: absolute;
      top: 0;
      right: 100%;
      display: grid;
      place-items: center;
      width: 1.5rem;
      height: 1.75rem;
      margin-right: 0.125rem;
      border-radius: var(--radius-icon);
      background: var(--color-surface);
      color: var(--color-text-primary);
      cursor: grab;
      opacity: 0;
      touch-action: none;
    }
    .ls-block:hover .ls-handle, .ls-selected .ls-handle, .ls-handle:focus-visible { opacity: 1; }
    .ls-slide[data-device='mobile'] .ls-handle { right: 0; margin-right: 0; top: -0.875rem; }
    .ls-handle:focus-visible, .ls-media-button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
    .ls-hint { margin: 0; padding: 2em 1em; border: 1px dashed currentColor; border-radius: var(--radius-xl); font-size: max(calc(24 * var(--ls-u)), var(--fs-xs)); text-align: center; opacity: 0.8; }
    .cdk-drag-preview { box-shadow: var(--shadow-card); border-radius: var(--radius-lg); background: var(--color-surface); color: var(--color-text-primary); }
    .cdk-drag-placeholder { opacity: 0.35; }
    .cdk-drop-list-dragging .ls-block:not(.cdk-drag-placeholder) { transition: transform var(--transition-fast); }

    .ls-slide[data-mode='play'] :is(.ls-body, .ls-media) { animation: ls-fade 420ms ease-out both; }
    .ls-slide[data-effect='none'] :is(.ls-body, .ls-media) { animation: none; }
    .ls-slide[data-effect='slide_left'] :is(.ls-body, .ls-media) { animation-name: ls-left; }
    .ls-slide[data-effect='slide_right'] :is(.ls-body, .ls-media) { animation-name: ls-right; }
    .ls-slide[data-effect='slide_up'] :is(.ls-body, .ls-media) { animation-name: ls-up; }
    .ls-slide[data-effect='zoom'] :is(.ls-body, .ls-media) { animation-name: ls-zoom; }
    @keyframes ls-fade { from { opacity: 0; } }
    @keyframes ls-left { from { opacity: 0; transform: translateX(-4%); } }
    @keyframes ls-right { from { opacity: 0; transform: translateX(4%); } }
    @keyframes ls-up { from { opacity: 0; transform: translateY(5%); } }
    @keyframes ls-zoom { from { opacity: 0; transform: scale(0.94); } }
    @media (prefers-reduced-motion: reduce) {
      .ls-slide[data-mode] :is(.ls-body, .ls-media) { animation: none; }
      .cdk-drop-list-dragging .ls-block:not(.cdk-drag-placeholder) { transition: none; }
    }
  `,
})
export class LearningSlideCanvasComponent {
  readonly slide = input.required<LearningSlideInput>();
  readonly media = input.required<RouteMedia>();
  readonly mode = input<'edit' | 'play' | 'thumb'>('thumb');
  readonly device = input<'desktop' | 'mobile'>('desktop');
  readonly selectedBlockId = input<string | null>(null);
  /** Solo en `play`: qué video está de turno. */
  readonly playback = input<SlidePlayback>(IDLE_PLAYBACK);

  readonly blockSelected = output<string | null>();
  readonly blockChanged = output<BlockChange>();
  readonly blockMoved = output<{ from: number; to: number }>();
  /** Un tipo de bloque soltado desde la paleta. */
  readonly blockDropped = output<{ type: LearningBlockType; index: number }>();
  readonly mediaRequested = output<void>();
  readonly next = output<void>();
  readonly videoEvent = output<SlideVideoEvent>();

  protected readonly dropId = CANVAS_DROP_ID;
  protected readonly labels = BLOCK_LABELS;
  protected readonly clock = clockLabel;

  /** Un video siempre necesita su espacio: «solo texto» y «de fondo» van arriba. */
  protected readonly layout = computed(() => {
    const { kind, layout } = this.slide();
    return kind === 'video' && (layout === 'text_only' || layout === 'image_full') ? 'image_top' : layout;
  });
  protected readonly image = computed(() => {
    const key = this.slide().image_key;
    return key ? (this.media().images.get(key) ?? null) : null;
  });
  protected readonly video = computed(() => {
    const id = this.slide().video_id;
    return id ? (this.media().videos.get(id) ?? null) : null;
  });
  /** Quien edita ve el espacio de la imagen que falta; quien mira, solo el texto. */
  protected readonly hasMedia = computed(() => {
    const slide = this.slide();
    if (slide.kind === 'video') return this.mode() !== 'play' || !!this.video();
    if (slide.layout === 'text_only') return false;
    return this.mode() === 'edit' || !!slide.image_key;
  });
  /** Al reproducir, un video citado dos veces sale una sola, igual que en el visor. */
  protected readonly shownBlocks = computed(() => {
    const { kind, video_id, content } = this.slide();
    if (this.mode() !== 'play') return content.blocks;
    const seen = new Set(kind === 'video' ? [video_id] : []);
    return content.blocks.filter((block) => {
      if (block.type !== 'video') return true;
      if (seen.has(block.video_id)) return false;
      seen.add(block.video_id);
      return true;
    });
  });
  protected readonly mediaAction = computed(() => {
    const slide = this.slide();
    if (slide.kind === 'video') return slide.video_id ? 'Cambiar video' : 'Escoger video';
    return slide.image_key ? 'Cambiar imagen' : 'Agregar imagen';
  });

  protected select(event: Event, id: string): void {
    event.stopPropagation();
    this.blockSelected.emit(id);
  }

  protected onMedia(event: Event): void {
    event.stopPropagation();
    this.mediaRequested.emit();
  }

  protected onArrow(event: Event, index: number, step: 1 | -1): void {
    event.preventDefault();
    this.blockMoved.emit({ from: index, to: index + step });
  }

  protected onDrop(event: CdkDragDrop<LearningBlock[], unknown, LearningBlockType | undefined>): void {
    if (event.previousContainer === event.container)
      this.blockMoved.emit({ from: event.previousIndex, to: event.currentIndex });
    else if (event.item.data) this.blockDropped.emit({ type: event.item.data, index: event.currentIndex });
  }
}
