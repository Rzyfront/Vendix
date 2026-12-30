import { ChangeDetectionStrategy, Component, ElementRef, Injector, afterNextRender, computed, inject, input, output } from '@angular/core';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import {
  LEARNING_LIMITS,
  type LearningBlock,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { LearningVideoComponent } from '../../../store/help/learning-routes/components/learning-video.component';
import { DEFAULT_TEXT_SIZE, clockLabel, isStyled, type RouteMedia } from '../state/learning-route-doc';
import { IDLE_PLAYBACK, type SlidePlayback, type SlideVideoEvent } from '../state/learning-route-playback';
import { InlineTextDirective } from './inline-text.directive';

/** Un cambio de un bloque; `field` junta lo que se escribe seguido en un solo «Deshacer». */
export interface BlockChange {
  block: LearningBlock;
  field?: string;
}

/**
 * Un bloque de una diapositiva. Hereda colores y escala (`--ls-*`) del lienzo.
 * `mode`: `edit` escribe encima, `play` reproduce y `thumb` solo muestra.
 */
@Component({
  selector: 'app-learning-slide-block',
  standalone: true,
  imports: [IconComponent, InlineTextDirective, LearningVideoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let item = block();
    @let edit = mode() === 'edit';
    @switch (item.type) {
      @case ('eyebrow') {
        <p
          class="ls-text ls-eyebrow"
          [style]="textStyle()"
          [appInlineText]="item.text"
          [editable]="edit"
          [multiline]="false"
          label="Antetítulo"
          (textChange)="setText($event)"
        ></p>
      }
      @case ('title') {
        <h2
          class="ls-text ls-title"
          [style]="textStyle()"
          [appInlineText]="item.text"
          [editable]="edit"
          label="Título"
          (textChange)="setText($event)"
        ></h2>
      }
      @case ('text') {
        <p
          class="ls-text"
          [style]="textStyle()"
          [appInlineText]="item.text"
          [editable]="edit"
          label="Texto"
          (textChange)="setText($event)"
        ></p>
      }
      @case ('list') {
        <ul class="ls-list" [style]="textStyle()" [attr.role]="item.ordered ? 'list' : null">
          @for (entry of item.items; track $index; let index = $index) {
            <li class="ls-item">
              <span class="ls-marker" aria-hidden="true">
                @if (item.ordered) {
                  {{ index + 1 }}
                } @else {
                  <app-icon name="check" size="1em" />
                }
              </span>
              <span
                class="ls-text ls-entry"
                [appInlineText]="entry"
                [editable]="edit"
                [multiline]="false"
                [maxLength]="limits.list_item"
                [label]="'Punto ' + (index + 1)"
                (textChange)="setItem(index, $event)"
                (enter)="addItem(index)"
                (keydown.backspace)="onBackspace($event, index)"
              ></span>
            </li>
          }
        </ul>
      }
      @case ('image') {
        @if (image(); as url) {
          <img class="ls-image" [src]="url" [alt]="item.alt" loading="lazy" draggable="false" />
        } @else {
          <div class="ls-missing">
            <app-icon name="image" size="1.4em" />
            <span>Cargando la imagen</span>
          </div>
        }
      }
      @case ('video') {
        @if (video(); as clip) {
          @if (mode() === 'play') {
            <app-learning-video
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
            <div class="ls-poster">
              @if (clip.thumbnail_url) {
                <img [src]="clip.thumbnail_url" alt="" loading="lazy" draggable="false" />
              }
              <span class="ls-play"><app-icon name="play" size="1em" /></span>
              <span class="ls-caption">{{ clip.title }} · {{ clock(clip.duration_seconds) }}</span>
            </div>
          }
        } @else {
          <div class="ls-missing">
            <app-icon name="video" size="1.4em" />
            <span>{{ edit ? 'Este video ya no está publicado. Cámbialo o quítalo.' : 'Video no disponible' }}</span>
          </div>
        }
      }
      @case ('button') {
        @if (mode() === 'play' && item.action === 'next') {
          <button type="button" class="ls-button" [style.font-size]="fontSize()" (click)="next.emit()">
            {{ item.label }}
          </button>
        } @else if (mode() === 'play' && item.href?.startsWith('https://')) {
          <a class="ls-button" [style.font-size]="fontSize()" [href]="item.href" target="_blank" rel="noopener noreferrer">
            {{ item.label }}
          </a>
        } @else {
          <span
            class="ls-button"
            [style.font-size]="fontSize()"
            [attr.title]="mode() === 'play' ? 'En la tienda abre ' + item.href : null"
            [appInlineText]="item.label"
            [editable]="edit"
            [multiline]="false"
            [maxLength]="limits.button_label"
            label="Texto del botón"
            (textChange)="setText($event)"
          ></span>
        }
      }
    }
  `,
  styles: `
    :host { display: block; min-width: 0; }
    .ls-text {
      margin: 0;
      min-height: 1em;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      line-height: 1.4;
      outline: none;
    }
    .ls-text[contenteditable]:empty::before { content: 'Escribe aquí'; opacity: 0.5; }
    .ls-title { font-weight: var(--fw-bold); line-height: 1.12; letter-spacing: -0.02em; }
    .ls-eyebrow {
      color: var(--ls-accent);
      font-weight: var(--fw-bold);
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }
    .ls-list { display: flex; flex-direction: column; gap: 0.6em; margin: 0; padding: 0; list-style: none; }
    .ls-item { display: flex; align-items: flex-start; gap: 0.6em; }
    .ls-entry { flex: 1; min-width: 0; }
    .ls-marker {
      display: inline-flex;
      flex-shrink: 0;
      justify-content: center;
      width: 1.2em;
      line-height: 1.4;
      color: var(--ls-accent);
      font-weight: var(--fw-bold);
    }
    .ls-marker app-icon { margin-top: 0.2em; }
    .ls-image {
      display: block;
      width: 100%;
      max-height: calc(420 * var(--ls-u));
      object-fit: contain;
      border-radius: var(--radius-xl);
    }
    .ls-poster {
      position: relative;
      aspect-ratio: 16 / 9;
      overflow: hidden;
      border-radius: var(--radius-xl);
      background: var(--ls-scrim);
      color: var(--ls-on-scrim);
      font-size: calc(22 * var(--ls-u));
    }
    .ls-poster img { width: 100%; height: 100%; object-fit: cover; opacity: 0.8; }
    .ls-play {
      position: absolute;
      inset: 0;
      margin: auto;
      display: grid;
      place-items: center;
      width: 3em;
      height: 3em;
      border-radius: 9999px;
      background: var(--ls-scrim);
    }
    .ls-caption {
      position: absolute;
      inset: auto 0 0;
      padding: 0.5em 0.8em;
      overflow: hidden;
      background: var(--ls-scrim);
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ls-missing {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.5em;
      padding: 1.5em;
      border: 1px dashed currentColor;
      border-radius: var(--radius-xl);
      font-size: calc(22 * var(--ls-u));
      text-align: center;
      opacity: 0.8;
    }
    .ls-button {
      display: inline-block;
      min-width: 2em;
      padding: 0.6em 1.2em;
      border-radius: var(--radius-lg);
      background: var(--ls-button);
      color: var(--ls-on-button);
      font-weight: var(--fw-semibold);
      line-height: 1.3;
      text-decoration: none;
      outline: none;
    }
    button.ls-button:focus-visible, a.ls-button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
  `,
})
export class LearningSlideBlockComponent {
  readonly block = input.required<LearningBlock>();
  readonly media = input.required<RouteMedia>();
  readonly mode = input<'edit' | 'play' | 'thumb'>('thumb');
  /** Solo en `play`: qué video está de turno. */
  readonly playback = input<SlidePlayback>(IDLE_PLAYBACK);

  readonly changed = output<BlockChange>();
  readonly next = output<void>();
  readonly videoEvent = output<SlideVideoEvent>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);

  protected readonly limits = LEARNING_LIMITS;
  protected readonly clock = clockLabel;

  protected readonly image = computed(() => {
    const block = this.block();
    return block.type === 'image' ? (this.media().images.get(block.image_key) ?? null) : null;
  });
  protected readonly video = computed(() => {
    const block = this.block();
    return block.type === 'video' ? (this.media().videos.get(block.video_id) ?? null) : null;
  });
  protected readonly fontSize = computed(() => {
    const block = this.block();
    if (block.type === 'button') return `calc(${DEFAULT_TEXT_SIZE.button} * var(--ls-u))`;
    return isStyled(block)
      ? `calc(${block.style?.size ?? DEFAULT_TEXT_SIZE[block.type]} * var(--ls-u))`
      : null;
  });
  protected readonly textStyle = computed<Record<string, string | null>>(() => {
    const block = this.block();
    const style = isStyled(block) ? block.style : undefined;
    return {
      'font-size': this.fontSize(),
      'font-weight': style?.bold ? 'var(--fw-bold)' : null,
      'font-style': style?.italic ? 'italic' : null,
      'text-align': style?.align ?? null,
      color: style?.color === 'brand' ? 'var(--ls-accent)' : style?.color === 'muted' ? 'var(--ls-muted)' : null,
    };
  });

  protected setText(text: string): void {
    const block = this.block();
    if (block.type === 'button') this.changed.emit({ block: { ...block, label: text }, field: 'text' });
    else if (block.type === 'eyebrow' || block.type === 'title' || block.type === 'text')
      this.changed.emit({ block: { ...block, text }, field: 'text' });
  }

  protected setItem(index: number, text: string): void {
    const block = this.block();
    if (block.type !== 'list') return;
    const items = block.items.map((item, position) => (position === index ? text : item));
    this.changed.emit({ block: { ...block, items }, field: `item-${index}` });
  }

  protected addItem(index: number): void {
    const block = this.block();
    if (block.type !== 'list' || block.items.length >= LEARNING_LIMITS.list_items) return;
    this.changed.emit({
      block: { ...block, items: [...block.items.slice(0, index + 1), '', ...block.items.slice(index + 1)] },
    });
    this.focusItem(index + 1);
  }

  /** Borrar en un punto vacío lo quita, como en cualquier editor de texto. */
  protected onBackspace(event: Event, index: number): void {
    const block = this.block();
    if (this.mode() !== 'edit' || block.type !== 'list' || block.items[index] || block.items.length < 2) return;
    event.preventDefault();
    this.changed.emit({ block: { ...block, items: block.items.filter((_, position) => position !== index) } });
    this.focusItem(Math.max(0, index - 1));
  }

  private focusItem(index: number): void {
    afterNextRender(
      () => {
        const entry = this.host.querySelectorAll<HTMLElement>('.ls-entry')[index];
        if (!entry) return;
        entry.focus();
        const selection = window.getSelection();
        selection?.selectAllChildren(entry);
        selection?.collapseToEnd();
      },
      { injector: this.injector },
    );
  }
}
