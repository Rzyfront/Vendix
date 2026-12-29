import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import type { LearningVideo } from '../../../../../../shared/learning-routes/learning-routes.contract';
import { VideoPlayerComponent } from '../../video-library/components/video-player/video-player.component';
import type { VideoSourceType } from '../../video-library/models/video.model';
import type { PlayerCue } from '../state/learning-player.store';

const YOUTUBE = 'https://www.youtube-nocookie.com';
const VIMEO = 'https://player.vimeo.com';
/** Cuánto se espera a que un video incrustado arranque antes de pedir un toque. */
const START_MS = 5000;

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
  template: `
    @if (!loom() || turn()) {
      <app-video-player
        [videoUrl]="video().video_url"
        [videoSource]="source()"
        [externalId]="video().external_id"
        [autoplay]="loom()"
      />
    } @else if (video().thumbnail_url) {
      <img class="block w-full aspect-video rounded-2xl object-cover" [src]="video().thumbnail_url" alt="" />
    }
  `,
  styles: `:host { display: block; min-width: 0; }`,
})
export class LearningVideoComponent {
  readonly video = input.required<LearningVideo>();
  /** Le toca a este video. */
  readonly turn = input(false);
  readonly playing = input(false);
  readonly muted = input(false);
  readonly cue = input<PlayerCue>({ at: 0, nonce: 0 });

  readonly time = output<number>();
  readonly ended = output<void>();
  readonly playingChange = output<boolean>();
  readonly failed = output<void>();

  protected readonly source = computed(() => this.video().video_source as VideoSourceType);
  protected readonly loom = computed(() => this.source() === 'LOOM');
  private readonly active = computed(() => this.turn() && this.playing());

  private readonly player = viewChild(VideoPlayerComponent);
  private readonly element = computed(() => this.player()?.html5Player()?.nativeElement ?? null);
  private readonly frame = computed(() => this.player()?.iframePlayer()?.nativeElement ?? null);

  private ready = false;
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
    inject(DestroyRef).onDestroy(() => this.clearStart());
  }

  // ── Archivo propio ────────────────────────────────────────────────────────

  private bindElement(element: HTMLVideoElement, signal: AbortSignal): void {
    const on = (name: string, handler: () => void) =>
      element.addEventListener(name, () => this.turn() && handler(), { signal });
    on('timeupdate', () => this.time.emit(element.currentTime));
    on('ended', () => this.ended.emit());
    on('error', () => this.failed.emit());
    on('play', () => this.playingChange.emit(true));
    on('pause', () => {
      if (!element.ended && this.playing()) this.playingChange.emit(false);
    });
  }

  // ── YouTube y Vimeo ───────────────────────────────────────────────────────

  private bindFrame(frame: HTMLIFrameElement, source: VideoSourceType, signal: AbortSignal): void {
    this.ready = false;
    this.frameState = 'idle';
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
          if (source === 'VIMEO')
            for (const value of ['play', 'pause', 'ended', 'timeupdate'])
              this.post({ method: 'addEventListener', value });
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
    const { currentTime, playerState } = info as { currentTime?: unknown; playerState?: unknown };
    if (typeof playerState === 'number') this.onYoutubeState(playerState);
    if (typeof currentTime === 'number') this.onFrameTime(currentTime);
  }

  private onYoutubeState(state: number): void {
    if (state === 1) this.onFrameState('playing');
    else if (state === 2) this.onFrameState('paused');
    else if (state === 0) this.onFrameEnded();
  }

  private onVimeo(message: Record<string, unknown>): void {
    const seconds = (message['data'] as { seconds?: unknown } | undefined)?.seconds;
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
    if (this.turn() && this.frameState === 'playing') this.time.emit(seconds);
  }

  private onFrameState(state: 'playing' | 'paused'): void {
    if (this.frameState === state) return;
    this.frameState = state;
    if (state === 'playing') this.clearStart();
    if (!this.turn()) return;
    if (state === 'playing' || this.playing()) this.playingChange.emit(state === 'playing');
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
      if (Math.abs(element.currentTime - at) > 0.5 || element.ended) element.currentTime = at;
      return;
    }
    if (!this.ready) return;
    // Un video sin empezar ya está en cero: ubicarlo ahí solo lo haría cargar.
    if (at === 0 && this.frameState === 'idle' && !this.active()) return;
    if (this.source() === 'YOUTUBE') this.command('seekTo', [at, true]);
    else this.post({ method: 'setCurrentTime', value: at });
  }

  private sync(): void {
    const active = this.active();
    const muted = this.muted();
    const element = this.element();
    if (element) {
      element.muted = muted;
      if (!active) element.pause();
      else if (element.error) this.failed.emit();
      else if (element.paused)
        element.play()?.catch((error: DOMException) => {
          if (error?.name === 'NotAllowedError' && this.active()) this.playingChange.emit(false);
        });
      return;
    }
    this.clearStart();
    if (!this.ready) return;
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
        if (this.active() && this.frameState !== 'playing') this.playingChange.emit(false);
      }, START_MS);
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
