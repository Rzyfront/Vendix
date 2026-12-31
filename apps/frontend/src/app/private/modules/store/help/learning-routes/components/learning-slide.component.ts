import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { Router } from '@angular/router';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  isLearningHref,
  type LearningBlock,
  type LearningSlideView,
} from '../../../../../../shared/learning-routes/learning-routes.contract';
import { LearningPlayerStore } from '../state/learning-player.store';
import { slideSegments } from '../state/player-route';
import { LearningVideoComponent } from './learning-video.component';

type Entrance = 'none' | 'fade' | 'slide_left' | 'slide_right' | 'slide_up' | 'zoom';

/** Tamaños de fábrica en un lienzo de 1280; los mismos que usa el editor. */
const TEXT_SIZE = { eyebrow: 20, title: 54, text: 28, list: 26, button: 24 } as const;

/**
 * Una diapositiva a todo el espacio disponible. `--ls-u` es un pixel de un lienzo de
 * 1280 × 720 (o de 600 de ancho en vertical, donde siempre hay una columna).
 */
@Component({
  selector: 'app-learning-slide',
  standalone: true,
  imports: [IconComponent, LearningVideoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let item = slide();
    <div
      class="ls-slide"
      [attr.data-theme-key]="item.content.theme"
      [attr.data-layout]="layout()"
      [attr.data-enter]="current() ? entrance() : null"
      [class.ls-has-media]="hasMedia()"
      [class.ls-only-media]="hasMedia() && !hasBody()"
      [class.ls-expanded]="stageVideo() !== null"
      [class.ls-tall]="player.isTall(stageVideo())"
      [class.ls-pinned]="pinnedVideo() !== null"
      [style.--pin-ratio]="pinnedVideo() === null ? null : player.shapeOf(pinnedVideo()!)"
      [style.--main-ratio]="item.video ? player.shapeOf(item.video.id) : null"
    >
      @if (hasMedia()) {
        <div class="ls-media">
          @if (item.kind === 'video' && item.video; as clip) {
            <div class="ls-player">
              <app-learning-video
                [class.ls-on]="stageVideo() === clip.id"
                [fit]="true"
                (shape)="player.videoShape(clip.id, $event)"
                [video]="clip"
                [turn]="isTurn(clip.id)"
                [playing]="player.playing()"
                [muted]="player.muted()"
                [cue]="player.cue()"
                (time)="player.videoTime($event.seconds, $event.duration)"
                (ended)="player.videoEnded()"
                (playingChange)="player.videoPlaying($event)"
                (failed)="player.videoFailed()"
                (requested)="player.videoRequested(clip.id)"
              />
            </div>
          } @else if (item.image_url) {
            <img class="ls-photo" [src]="item.image_url" [alt]="item.image_alt" draggable="false" />
          }
        </div>
      }
      @if (hasBody()) {
        <div class="ls-body">
          <div class="ls-blocks">
            @if (item.kind === 'video' && !item.video) {
              <p class="ls-missing">
                <app-icon name="video" size="1.2em" />
                Este video ya no está disponible. Puedes seguir con la ruta.
              </p>
            }
            @for (block of item.content.blocks; track block.id) {
              @switch (block.type) {
                @case ('eyebrow') {
                  <p class="ls-text ls-eyebrow" [style]="textStyle(block)">{{ block.text }}</p>
                }
                @case ('title') {
                  <h2 class="ls-text ls-title" [style]="textStyle(block)">{{ block.text }}</h2>
                }
                @case ('text') {
                  <p class="ls-text" [style]="textStyle(block)">{{ block.text }}</p>
                }
                @case ('list') {
                  <ul class="ls-list" role="list" [style]="textStyle(block)">
                    @for (entry of block.items; track $index) {
                      <li class="ls-item">
                        <span class="ls-marker" aria-hidden="true">
                          @if (block.ordered) {
                            {{ $index + 1 }}
                          } @else {
                            <app-icon name="check" size="1em" />
                          }
                        </span>
                        <span class="ls-text ls-entry">{{ entry }}</span>
                      </li>
                    }
                  </ul>
                }
                @case ('image') {
                  @if (block.image_url) {
                    <img class="ls-image" [src]="block.image_url" [alt]="block.alt" draggable="false" />
                  }
                }
                @case ('video') {
                  @if (block.video && !repeatsMain(block.video.id)) {
                    <app-learning-video
                      class="ls-inline-video"
                      [class.ls-on]="stageVideo() === block.video.id"
                      [class.ls-pin]="pinnedVideo() === block.video.id"
                      [class.ls-inline-tall]="player.isTall(block.video.id)"
                      [fit]="true"
                      (shape)="player.videoShape(block.video.id, $event)"
                      [video]="block.video"
                      [turn]="isTurn(block.video.id)"
                      [playing]="player.playing()"
                      [muted]="player.muted()"
                      [cue]="player.cue()"
                      (time)="player.videoTime($event.seconds, $event.duration)"
                      (ended)="player.videoEnded()"
                      (playingChange)="player.videoPlaying($event)"
                      (failed)="player.videoFailed()"
                      (requested)="player.videoRequested(block.video.id)"
                    />
                  }
                }
                @case ('button') {
                  @if (block.action === 'next') {
                    <button type="button" class="ls-button" [style.font-size]="buttonSize" (click)="player.next()">
                      {{ block.label }}
                    </button>
                  } @else if (link(block.href); as href) {
                    @if (href.startsWith('/')) {
                      <a class="ls-button" [style.font-size]="buttonSize" [href]="href" (click)="openScreen($event, href)">
                        {{ block.label }}
                      </a>
                    } @else {
                      <a class="ls-button" [style.font-size]="buttonSize" [href]="href" target="_blank" rel="noopener noreferrer">
                        {{ block.label }}
                      </a>
                    }
                  }
                }
              }
            }
          </div>
        </div>
      }
    </div>
  `,
  styleUrl: './learning-slide.component.scss',
})
export class LearningSlideComponent {
  protected readonly player = inject(LearningPlayerStore);
  private readonly router = inject(Router);

  readonly slide = input.required<LearningSlideView>();
  /** La que se está viendo; las vecinas ya están montadas para no hacer esperar. */
  readonly current = input(false);
  /** Al deslizar con el dedo la diapositiva ya venía a la vista: entra sin efecto. */
  readonly animate = input(true);

  protected readonly buttonSize = fontSize(TEXT_SIZE.button);

  /** Un video necesita su espacio: «solo texto» y «de fondo» lo llevan arriba. */
  protected readonly layout = computed(() => {
    const { kind, layout } = this.slide();
    return kind === 'video' && (layout === 'text_only' || layout === 'image_full')
      ? 'image_top'
      : layout;
  });
  protected readonly hasMedia = computed(() => {
    const slide = this.slide();
    if (slide.kind === 'video') return !!slide.video;
    return slide.layout !== 'text_only' && !!slide.image_url;
  });
  protected readonly hasBody = computed(
    () => this.slide().content.blocks.length > 0 || !this.hasMedia(),
  );
  protected readonly entrance = computed<Entrance>(() =>
    this.animate() ? this.slide().effect : 'none',
  );

  /**
   * El video que en un celular se queda con todo el espacio. Las vecinas ya vienen así
   * si arrancan con video: al deslizar no cambian de forma.
   */
  protected readonly stageVideo = computed(() => {
    if (this.current()) return this.player.textShown() ? null : this.player.watchingId();
    return this.firstVideo();
  });

  /**
   * El video horizontal del texto que está de turno. Con el celular parado sube al
   * comienzo de la diapositiva: en su lugar puede quedar fuera de la vista.
   */
  protected readonly pinnedVideo = computed(() => {
    const id = this.current() ? this.player.videoId() : this.firstVideo();
    return id === null || this.repeatsMain(id) || this.player.isTall(id) ? null : id;
  });

  /** El video con el que arranca la diapositiva, si no empieza por voz o lectura. */
  private readonly firstVideo = computed(() => {
    const [first] = slideSegments(this.slide());
    return first?.kind === 'video' ? first.video.id : null;
  });

  protected isTurn(videoId: number): boolean {
    return this.current() && this.player.phase() === 'playing' && this.player.videoId() === videoId;
  }

  protected repeatsMain(videoId: number): boolean {
    const slide = this.slide();
    return slide.kind === 'video' && slide.video?.id === videoId;
  }

  protected textStyle(block: LearningBlock): Record<string, string | null> {
    if (block.type === 'image' || block.type === 'video' || block.type === 'button') return {};
    const style = block.style;
    return {
      'font-size': fontSize(style?.size ?? TEXT_SIZE[block.type]),
      'font-weight': style?.bold ? 'var(--fw-bold)' : null,
      'font-style': style?.italic ? 'italic' : null,
      'text-align': style?.align ?? null,
      color:
        style?.color === 'brand'
          ? 'var(--ls-accent)'
          : style?.color === 'muted'
            ? 'var(--ls-muted)'
            : null,
    };
  }

  protected link(href: string | undefined): string | null {
    return isLearningHref(href) ? href : null;
  }

  protected openScreen(event: MouseEvent, href: string): void {
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    void this.router.navigateByUrl(href);
  }
}

/** Nunca por debajo de lo que se lee cómodo en un celular. */
function fontSize(size: number): string {
  return `max(calc(${size} * var(--ls-u)), var(--ls-min))`;
}
