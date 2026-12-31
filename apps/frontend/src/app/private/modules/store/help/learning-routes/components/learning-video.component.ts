import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { LearningVideo } from '../../../../../../shared/learning-routes/learning-routes.contract';
import { VideoPlayerComponent } from '../../video-library/components/video-player/video-player.component';
import type { VideoSourceType } from '../../video-library/models/video.model';
import type { PlayerCue } from '../state/learning-player.store';

/** También lo usa la vista previa del editor. */
export type { PlayerCue };

const YOUTUBE = 'https://www.youtube-nocookie.com';
const VIMEO = 'https://player.vimeo.com';
const WIDE_RATIO = 16 / 9;
const TALL_RATIO = 9 / 16;
/** Cuánto se espera a que un video incrustado arranque antes de pedir un toque. */
const START_MS = 5000;
/** Cuánto se espera a que YouTube o Vimeo respondan: hay redes que los bloquean. */
const ANSWER_MS = 10_000;

/**
 * El reproductor de la biblioteca, manejado por el visor: arranca, pausa, se ubica
 * en un segundo y avisa cómo va. YouTube y Vimeo se manejan por mensajes; Loom no
 * tiene esos mensajes, así que solo se carga cuando le toca y la persona decide.
 */
@Component({
  selector: 'app-learning-video',
  standalone: true,
  imports: [VideoPlayerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.lv-fit]': 'fit()',
    '[class.lv-turn]': 'turn()',
    '[style.--video-ratio]': 'fit() ? ratio() : null',
  },
  template: `
    @if (!loom() || turn()) {
      <app-video-player
        [videoUrl]="video().video_url"
        [videoSource]="source()"
        [externalId]="video().external_id"
        [autoplay]="loom()"
        [fill]="fit()"
      />
    } @else if (video().thumbnail_url) {
      <img class="block w-full aspect-video rounded-2xl object-cover" [src]="video().thumbnail_url" alt="" />
    }
    @if (broken()) {
      <p class="lv-broken" role="status">
        No pudimos cargar este video. Toca «Repetir» para intentarlo otra vez o sigue con la ruta.
      </p>
    }
  `,
  styles: `
    :host { display: block; position: relative; min-width: 0; }
    :host(.lv-fit) { aspect-ratio: var(--video-ratio); }
    :host(.lv-fit) app-video-player { position: absolute; inset: 0; }
    .lv-broken {
      position: absolute;
      inset: 0 0 auto;
      margin: 0;
      padding: 0.75rem 1rem;
      border-radius: 1rem 1rem 0 0;
      background: color-mix(in srgb, black 80%, transparent);
      color: white;
      font-size: var(--fs-sm);
      line-height: 1.35;
      text-align: center;
      pointer-events: none;
    }
  `,
})
export class LearningVideoComponent {
  readonly video = input.required<LearningVideo>();
  /** Le toca a este video. */
  readonly turn = input(false);
  readonly playing = input(false);
  readonly muted = input(false);
  readonly cue = input<PlayerCue>({ at: 0, nonce: 0 });
  /** Toma la forma real del video (ancho ÷ alto). El editor sigue con el cuadro 16:9. */
  readonly fit = input(false);

  readonly time = output<{ seconds: number; duration: number }>();
  readonly ended = output<void>();
  readonly playingChange = output<boolean>();
  readonly failed = output<void>();
  /** La persona lo reprodujo antes de que le tocara. */
  readonly requested = output<void>();
  /** Se supo la forma del video: ancho ÷ alto. */
  readonly shape = output<number>();

  protected readonly source = computed(() => this.video().video_source as VideoSourceType);
  protected readonly loom = computed(() => this.source() === 'LOOM');
  private readonly active = computed(() => this.turn() && this.playing());

  private readonly player = viewChild(VideoPlayerComponent);
  private readonly element = computed(() => this.player()?.html5Player()?.nativeElement ?? null);
  private readonly frame = computed(() => this.player()?.iframePlayer()?.nativeElement ?? null);

  /** No cargó en su último intento. */
  protected readonly broken = signal(false);
  protected readonly ratio = signal(WIDE_RATIO);
  private readonly youtubeId = computed(() =>
    this.fit() && this.source() === 'YOUTUBE' ? youtubeIdOf(this.video()) : null,
  );
  private ready = false;
  /** Se le pidió arrancar y todavía no ha contestado. */
  private asked = false;
  private frameDuration = 0;
  private frameWidth = 0;
  private frameHeight = 0;
  private frameState: 'playing' | 'paused' | 'idle' = 'idle';
  private startTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect((onCleanup) => {
      const element = this.element();
      if (!element) return;
      const listening = new AbortController();
      untracked(() => this.bindElement(element, listening.signal));
      onCleanup(() => listening.abort());
    });
    effect((onCleanup) => {
      const frame = this.frame();
      const source = this.source();
      if (!frame || source === 'LOOM') return;
      const listening = new AbortController();
      untracked(() => this.bindFrame(frame, source, listening.signal));
      onCleanup(() => listening.abort());
    });
    effect(() => {
      const { at } = this.cue();
      this.element();
      if (!this.turn()) return;
      untracked(() => this.seek(at));
    });
    effect(() => {
      this.active();
      this.muted();
      this.element();
      untracked(() => this.sync());
    });
    effect((onCleanup) => {
      const id = this.youtubeId();
      if (!id) return;
      const asking = new AbortController();
      void isShort(id, asking.signal).then((short) => {
        if (short && !asking.signal.aborted) this.measure(TALL_RATIO, 1);
      });
      onCleanup(() => asking.abort());
    });
    inject(DestroyRef).onDestroy(() => this.clearStart());
  }

  private measure(width: number, height: number): void {
    if (!this.fit() || !(width > 0) || !(height > 0)) return;
    this.ratio.set(width / height);
    this.shape.emit(width / height);
  }

  // ── Archivo propio ────────────────────────────────────────────────────────

  private bindElement(element: HTMLVideoElement, signal: AbortSignal): void {
    const on = (name: string, handler: () => void) =>
      element.addEventListener(name, () => this.turn() && handler(), { signal });
    const measure = () => this.measure(element.videoWidth, element.videoHeight);
    element.addEventListener('loadedmetadata', measure, { signal });
    measure();
    on('timeupdate', () =>
      this.time.emit({ seconds: element.currentTime, duration: element.duration || 0 }),
    );
    on('ended', () => this.ended.emit());
    on('error', () => this.fail());
    on('play', () => this.playingChange.emit(true));
    element.addEventListener(
      'play',
      () => {
        if (!this.turn() && !element.paused) this.requested.emit();
      },
      { signal },
    );
    on('pause', () => {
      if (!element.ended && this.playing()) this.playingChange.emit(false);
    });
  }

  // ── YouTube y Vimeo ───────────────────────────────────────────────────────

  private bindFrame(frame: HTMLIFrameElement, source: VideoSourceType, signal: AbortSignal): void {
    this.ready = false;
    this.frameState = 'idle';
    this.frameWidth = 0;
    this.frameHeight = 0;
    const origin = source === 'YOUTUBE' ? YOUTUBE : VIMEO;
    const greet = () =>
      source === 'YOUTUBE'
        ? this.post({ event: 'listening', id: 1, channel: 'widget' })
        : this.post({ method: 'ping' });
    frame.addEventListener('load', greet, { signal });
    window.addEventListener(
      'message',
      (event: MessageEvent) => {
        if (event.source !== frame.contentWindow || event.origin !== origin) return;
        const message = readMessage(event.data);
        if (!message) return;
        if (!this.ready) {
          this.ready = true;
          this.broken.set(false);
          if (source === 'VIMEO') {
            for (const value of ['play', 'pause', 'ended', 'timeupdate'])
              this.post({ method: 'addEventListener', value });
            if (this.fit())
              for (const method of ['getVideoWidth', 'getVideoHeight']) this.post({ method });
          }
          if (this.turn()) this.seek(this.cue().at);
          this.sync();
        }
        if (source === 'YOUTUBE') this.onYoutube(message);
        else this.onVimeo(message);
      },
      { signal },
    );
    greet();
  }

  private onYoutube(message: Record<string, unknown>): void {
    const info = message['info'];
    if (message['event'] === 'onStateChange' && typeof info === 'number') this.onYoutubeState(info);
    if (typeof info !== 'object' || info === null) return;
    const { currentTime, duration, playerState } = info as Record<string, unknown>;
    if (typeof duration === 'number') this.frameDuration = duration;
    if (typeof playerState === 'number') this.onYoutubeState(playerState);
    if (typeof currentTime === 'number') this.onFrameTime(currentTime);
  }

  private onYoutubeState(state: number): void {
    if (state === 1) this.onFrameState('playing');
    else if (state === 2) this.onFrameState('paused');
    else if (state === 0) this.onFrameEnded();
  }

  private onVimeo(message: Record<string, unknown>): void {
    const { method, value } = message;
    if (typeof value === 'number') {
      if (method === 'getVideoWidth') this.frameWidth = value;
      if (method === 'getVideoHeight') this.frameHeight = value;
      this.measure(this.frameWidth, this.frameHeight);
      return;
    }
    const { seconds, duration } = (message['data'] ?? {}) as Record<string, unknown>;
    if (typeof duration === 'number') this.frameDuration = duration;
    switch (message['event']) {
      case 'play':
        return this.onFrameState('playing');
      case 'pause':
        return this.onFrameState('paused');
      case 'timeupdate':
        return typeof seconds === 'number' ? this.onFrameTime(seconds) : undefined;
      case 'ended':
        return this.onFrameEnded();
    }
  }

  private onFrameTime(seconds: number): void {
    if (this.turn() && this.frameState === 'playing')
      this.time.emit({ seconds, duration: this.frameDuration });
  }

  private onFrameState(state: 'playing' | 'paused'): void {
    if (this.frameState === state) return;
    this.frameState = state;
    if (state === 'playing') this.clearStart();
    if (!this.turn()) {
      if (state === 'playing') this.playedEarly();
      return;
    }
    if (state === 'playing') this.asked = false;
    if (state === 'playing' || this.playing()) this.playingChange.emit(state === 'playing');
  }

  /** Arrancó sin ser su turno: tarde, por una orden vieja, o porque lo tocó la persona. */
  private playedEarly(): void {
    if (!this.asked) {
      this.requested.emit();
      return;
    }
    this.asked = false;
    if (this.source() === 'YOUTUBE') this.command('pauseVideo');
    else this.post({ method: 'pause' });
  }

  /** YouTube repite el final en varios mensajes: cuenta uno. */
  private onFrameEnded(): void {
    if (this.frameState !== 'playing') return;
    this.frameState = 'idle';
    if (this.turn()) this.ended.emit();
  }

  // ── Órdenes ───────────────────────────────────────────────────────────────

  private seek(at: number): void {
    const element = this.element();
    if (element) {
      if (element.error) {
        // `load()` borra el error y vuelve a pedir el archivo.
        element.load();
        this.broken.set(false);
      }
      if (Math.abs(element.currentTime - at) > 0.5 || element.ended) element.currentTime = at;
      return;
    }
    if (!this.ready) {
      if (this.broken()) this.reloadFrame();
      return;
    }
    // Un video sin empezar ya está en cero: ubicarlo ahí solo lo haría cargar.
    if (at === 0 && this.frameState === 'idle' && !this.active()) return;
    if (this.source() === 'YOUTUBE') this.command('seekTo', [at, true]);
    else this.post({ method: 'setCurrentTime', value: at });
  }

  /** El marco que nunca contestó no va a contestar solo: se pide otra vez. */
  private reloadFrame(): void {
    this.broken.set(false);
    const frame = this.frame();
    const src = frame?.getAttribute('src');
    if (src) frame!.setAttribute('src', src);
    this.sync();
  }

  private sync(): void {
    this.clearStart();
    const active = this.active();
    const muted = this.muted();
    const element = this.element();
    if (element) {
      element.muted = muted;
      if (!active) element.pause();
      else if (element.error) this.fail();
      else if (element.paused)
        element.play()?.catch((error: DOMException) => {
          if (error?.name === 'NotAllowedError' && this.active()) this.playingChange.emit(false);
        });
      return;
    }
    if (!this.ready) {
      // Un archivo propio avisa sus errores y Loom no avisa nada.
      if (active && !this.loom() && this.source() !== 'DIRECT_S3')
        this.startTimer = setTimeout(() => {
          if (this.active() && !this.ready) this.fail();
        }, ANSWER_MS);
      return;
    }
    if (active) this.asked = this.frameState !== 'playing';
    if (this.source() === 'YOUTUBE') {
      this.command(muted ? 'mute' : 'unMute');
      if (active) this.command('playVideo');
      else if (this.frameState === 'playing') this.command('pauseVideo');
    } else {
      this.post({ method: 'setMuted', value: muted });
      if (active) this.post({ method: 'play' });
      else if (this.frameState === 'playing') this.post({ method: 'pause' });
    }
    if (active && this.frameState !== 'playing')
      this.startTimer = setTimeout(() => {
        this.asked = false;
        if (this.active() && this.frameState !== 'playing') this.playingChange.emit(false);
      }, START_MS);
  }

  private fail(): void {
    this.broken.set(true);
    this.failed.emit();
  }

  private command(func: string, args: unknown[] = []): void {
    this.post({ event: 'command', func, args });
  }

  private post(payload: Record<string, unknown>): void {
    this.frame()?.contentWindow?.postMessage(
      JSON.stringify(payload),
      this.source() === 'YOUTUBE' ? YOUTUBE : VIMEO,
    );
  }

  private clearStart(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
  }
}

function youtubeIdOf(video: LearningVideo): string | null {
  const id =
    video.external_id ||
    /(?:youtu\.be\/|[?&]v=|\/(?:embed|shorts|v)\/)([\w-]{11})/.exec(video.video_url)?.[1];
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

/**
 * El marco de YouTube no dice la forma del video. Su ficha pública sí, pero solo si se
 * pregunta por la dirección de Short. Sin respuesta, se queda horizontal.
 */
async function isShort(id: string, signal: AbortSignal): Promise<boolean> {
  try {
    const page = encodeURIComponent(`https://www.youtube.com/shorts/${id}`);
    const response = await fetch(`https://www.youtube.com/oembed?format=json&url=${page}`, {
      signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) return false;
    const { width, height } = (await response.json()) as { width?: number; height?: number };
    return !!width && !!height && height > width;
  } catch {
    return false;
  }
}

function readMessage(data: unknown): Record<string, unknown> | null {
  try {
    const message: unknown = typeof data === 'string' ? JSON.parse(data) : data;
    return typeof message === 'object' && message !== null
      ? (message as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
