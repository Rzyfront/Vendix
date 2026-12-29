import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import type { PlayerCue } from '../../../store/help/learning-routes/components/learning-video.component';
import { LearningRouteEditorStore } from '../state/learning-route-editor.store';
import { slideSegments, type SlidePlayback, type SlideVideoEvent } from '../state/learning-route-playback';
import { LearningSlideCanvasComponent } from './learning-slide-canvas.component';

/**
 * El borrador como se verá al publicarlo, en computador o en celular. Usa las voces
 * guardadas y se salta las desactualizadas, igual que al publicar. No guarda avance.
 */
@Component({
  selector: 'app-learning-route-preview',
  standalone: true,
  imports: [ButtonComponent, IconComponent, LearningSlideCanvasComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.arrowRight)': 'step($event, 1)', '(keydown.arrowLeft)': 'step($event, -1)' },
  template: `
    <div class="flex flex-col items-center gap-3" data-testid="route-preview">
      <div class="flex w-full flex-wrap items-center justify-between gap-2">
        <div class="flex rounded-xl border border-border p-0.5" role="group" aria-label="Tamaño de pantalla">
          <app-button size="sm" [variant]="device() === 'desktop' ? 'primary' : 'ghost'" [ariaPressed]="device() === 'desktop'" data-testid="preview-desktop" (clicked)="device.set('desktop')">
            <app-icon slot="icon" name="monitor" [size]="14" /> Computador
          </app-button>
          <app-button size="sm" [variant]="device() === 'mobile' ? 'primary' : 'ghost'" [ariaPressed]="device() === 'mobile'" data-testid="preview-mobile" (clicked)="device.set('mobile')">
            <app-icon slot="icon" name="smartphone" [size]="14" /> Celular
          </app-button>
        </div>
        <app-button size="sm" variant="outline" [ariaPressed]="subtitles()" (clicked)="subtitles.set(!subtitles())">
          <app-icon slot="icon" name="message-square" [size]="14" /> Subtítulos
        </app-button>
      </div>

      @if (slide(); as current) {
        <div class="flex w-full gap-1" aria-hidden="true">
          @for (item of store.slides(); track item.key; let position = $index) {
            <span class="h-1 flex-1 rounded-full" [class.bg-primary]="position <= index()" [class.bg-border]="position > index()"></span>
          }
        </div>
        <div class="w-full" [class.max-w-5xl]="device() === 'desktop'" [class.max-w-sm]="device() === 'mobile'">
          @for (item of [current]; track item.key) {
            <app-learning-slide-canvas
              mode="play"
              [slide]="item"
              [media]="store.media()"
              [device]="device()"
              [playback]="playback()"
              (next)="go(1)"
              (videoEvent)="onVideo($event)"
            />
          }
          @if (subtitles() && current.script.trim()) {
            <p class="mt-2 rounded-xl border border-border bg-surface px-3 py-2 text-center text-sm text-text-primary" data-testid="preview-subtitles">{{ current.script }}</p>
          }
        </div>
        @if (loom()) {
          <p class="text-center text-xs text-text-primary" role="status" data-testid="preview-loom">
            Loom no avisa cuándo termina el video: para seguir hay que tocar «Siguiente».
          </p>
        }
        <div class="flex items-center gap-2">
          <app-button variant="outline" [disabled]="index() === 0" (clicked)="go(-1)">
            <app-icon slot="icon" name="chevron-left" [size]="16" /> Anterior
          </app-button>
          <app-button variant="outline" [ariaPressed]="running()" data-testid="preview-play" (clicked)="toggle()">
            <app-icon slot="icon" [name]="done() ? 'rotate-ccw' : running() ? 'pause' : 'play'" [size]="16" /> {{ done() ? 'Repetir' : running() ? 'Pausar' : 'Reproducir' }}
          </app-button>
          <app-button variant="outline" data-testid="preview-next" [disabled]="last()" (clicked)="go(1)">
            Siguiente <app-icon name="chevron-right" [size]="16" />
          </app-button>
        </div>
        <p class="text-xs text-text-primary" role="status">
          Diapositiva {{ index() + 1 }} de {{ store.slides().length }}{{ last() && store.doc()?.exam?.enabled ? '. Después sale el examen opcional.' : '' }}
        </p>
      } @else {
        <p class="py-16 text-sm text-text-primary">Agrega una diapositiva para ver la ruta.</p>
      }
      <audio #voice class="hidden" preload="auto" (ended)="onVoiceEnd()" (error)="onVoiceError()"></audio>
    </div>
  `,
})
export class LearningRoutePreviewComponent {
  protected readonly store = inject(LearningRouteEditorStore);
  private readonly player = viewChild<ElementRef<HTMLAudioElement>>('voice');

  protected readonly device = signal<'desktop' | 'mobile'>('desktop');
  protected readonly subtitles = signal(true);
  protected readonly slide = this.store.slide;
  protected readonly index = this.store.selectedIndex;
  protected readonly last = computed(() => this.index() >= this.store.slides().length - 1);

  /** Sigue en `true` al cambiar de diapositiva: la siguiente arranca sola. */
  protected readonly playing = signal(false);
  /** Cada «Repetir» suma uno: vuelve al comienzo de la diapositiva. */
  private readonly attempt = signal(0);
  private readonly visit = computed(() => ({ key: this.store.selectedKey(), attempt: this.attempt() }));
  private readonly position = linkedSignal({ source: this.visit, computation: () => 0 });
  /** La diapositiva terminó y espera un toque. */
  protected readonly done = linkedSignal({ source: this.visit, computation: () => false });
  /** La voz no cargó: se da el tiempo de leer, igual que en el visor. */
  private readonly voiceFailed = linkedSignal({ source: this.visit, computation: () => false });
  protected readonly running = computed(() => this.playing() && !this.done());

  private readonly segments = computed(() => {
    const slide = this.slide();
    return slide ? slideSegments(slide, this.store.media(), !this.voiceFailed()) : [];
  });
  private readonly segment = computed(() => this.segments()[this.position()] ?? null);
  // Valores sueltos: un guardado renueva `media` y no debe reiniciar lo que suena.
  private readonly voiceUrl = computed(() => {
    const segment = this.segment();
    return segment?.kind === 'voice' ? segment.url : null;
  });
  private readonly readSeconds = computed(() => {
    const segment = this.segment();
    return segment?.kind === 'read' ? segment.seconds : null;
  });
  private readonly videoId = computed(() => {
    const segment = this.segment();
    return segment?.kind === 'video' ? segment.video.id : null;
  });
  protected readonly loom = computed(() => {
    const segment = this.segment();
    return segment?.kind === 'video' && segment.video.video_source === 'LOOM';
  });
  /** Una orden nueva por tramo: dos voces iguales seguidas también vuelven a cero. */
  private readonly cue = computed<PlayerCue>(() => {
    this.visit();
    this.position();
    return { at: 0, nonce: this.attempt() };
  });
  protected readonly playback = computed<SlidePlayback>(() => ({
    // Loom no recibe órdenes: se pausa quitándolo.
    videoId: this.loom() && !this.running() ? null : this.videoId(),
    playing: this.running(),
    cue: this.cue(),
  }));

  private voiceCue: PlayerCue | null = null;
  private reading: { cue: PlayerCue | null; left: number } = { cue: null, left: 0 };

  constructor() {
    effect(() => {
      const player = this.player()?.nativeElement;
      const url = this.voiceUrl();
      const cue = this.cue();
      const running = this.running();
      if (!player) return;
      if (!url || !running) {
        player.pause();
        return;
      }
      if (this.voiceCue !== cue) {
        this.voiceCue = cue;
        if (player.getAttribute('src') !== url || player.error) player.src = url;
        player.currentTime = 0;
      }
      // Un archivo que no carga avisa por `error`; aquí solo importa el permiso del navegador.
      player.play()?.catch((error: DOMException) => {
        if (error?.name === 'NotAllowedError' && this.voiceCue === cue) this.playing.set(false);
      });
    });
    // Sin voz, la diapositiva dura lo que toma leerla; al pausar se guarda lo que falta.
    effect((onCleanup) => {
      const seconds = this.readSeconds();
      const cue = this.cue();
      if (seconds === null || !this.running()) return;
      if (this.reading.cue !== cue) this.reading = { cue, left: seconds * 1000 };
      const reading = this.reading;
      const startedAt = Date.now();
      const timer = setTimeout(() => this.segmentEnded(), reading.left);
      onCleanup(() => {
        clearTimeout(timer);
        reading.left = Math.max(0, reading.left - (Date.now() - startedAt));
      });
    });
  }

  protected toggle(): void {
    if (this.done()) {
      this.attempt.update((attempt) => attempt + 1);
      this.playing.set(true);
    } else this.playing.set(!this.playing());
  }

  protected onVoiceEnd(): void {
    if (this.voiceUrl()) this.segmentEnded();
  }

  protected onVoiceError(): void {
    if (this.voiceUrl()) this.voiceFailed.set(true);
  }

  protected onVideo({ id, type }: SlideVideoEvent): void {
    if (type === 'requested') {
      const index = this.segments().findIndex((segment) => segment.kind === 'video' && segment.video.id === id);
      if (index < 0) return;
      this.position.set(index);
      this.resume();
      return;
    }
    if (id !== this.videoId()) return;
    if (type === 'ended') this.segmentEnded();
    else if (type === 'playing') this.resume();
    else if (type === 'paused') this.playing.set(false);
    else if (this.position() < this.segments().length - 1) this.position.update((position) => position + 1);
    // El aviso del video dice que no cargó: espera un toque en vez de pasar de largo.
    else this.done.set(true);
  }

  private resume(): void {
    this.done.set(false);
    this.playing.set(true);
  }

  private segmentEnded(): void {
    if (this.position() < this.segments().length - 1) {
      this.position.update((position) => position + 1);
      return;
    }
    if (this.slide()?.advance === 'auto' && !this.last()) {
      this.go(1);
      return;
    }
    this.done.set(true);
    if (this.last()) this.playing.set(false);
  }

  protected step(event: Event, step: 1 | -1): void {
    if ((event.target as HTMLElement).closest('video, input')) return;
    event.preventDefault();
    this.go(step);
  }

  protected go(step: 1 | -1): void {
    const target = this.store.slides()[this.index() + step];
    if (target) this.store.select(target.key);
  }
}
