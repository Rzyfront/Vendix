import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { LearningSlideView } from '../../../../../../shared/learning-routes/learning-routes.contract';
import {
  captionAt,
  captionLines,
  locateSecond,
  slideSegments,
  type PlayerPoint,
  type PlayerRoute,
  type PlayerSegment,
} from './player-route';
import { ProgressSaver } from './progress-saver';
import { VoicePlayer } from './voice-player';

/**
 * `resume`: pregunta si continúa. `intro`: portada con «Empezar». `finished`: final.
 * El sonido solo arranca desde un toque en una de las dos primeras.
 */
export type PlayerPhase = 'resume' | 'intro' | 'playing' | 'finished' | 'exam';

/** Orden de colocar el video en un segundo; `nonce` distingue dos órdenes iguales. */
export interface PlayerCue {
  at: number;
  nonce: number;
}

const PREFERENCES_KEY = 'vendix_learning_viewer';
const TICK_MS = 250;
const SAVE_EVERY_MS = 10_000;

interface Preferences {
  muted: boolean;
  captions: boolean;
}

function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? '{}') as Partial<Preferences>;
    return { muted: saved.muted === true, captions: saved.captions !== false };
  } catch {
    return { muted: false, captions: true };
  }
}

/** Reproduce una ruta: qué diapositiva, qué tramo, en qué segundo, y cuándo guardarlo. */
@Injectable()
export class LearningPlayerStore {
  private readonly saver = inject(ProgressSaver);
  private readonly voice = new VoicePlayer({
    time: (seconds) => this.tick(seconds),
    ended: () => this.segmentEnded(),
    paused: () => this.pause(),
    resumed: () => this.voiceResumed(),
    blocked: () => this.playing.set(false),
    failed: () => this.voiceFailed(),
  });
  private clock: ReturnType<typeof setInterval> | null = null;
  private savedAt = 0;

  readonly route = signal<PlayerRoute | null>(null);
  readonly phase = signal<PlayerPhase>('intro');
  readonly index = signal(0);
  readonly playing = signal(false);
  /** Terminó y espera un toque para seguir. */
  readonly waiting = signal(false);
  readonly cue = signal<PlayerCue>({ at: 0, nonce: 0 });
  /** Series: videos vistos completos. */
  readonly watched = signal<ReadonlySet<string>>(new Set());
  /** La persona pidió ver el texto junto al video, en el celular. */
  readonly textShown = signal(false);
  /** Ancho ÷ alto de los videos que ya se midieron. */
  private readonly shapes = signal<ReadonlyMap<number, number>>(new Map());
  private readonly preferences = signal(readPreferences());
  private readonly segmentIndex = signal(0);
  /** Segundos dentro del tramo. */
  private readonly elapsed = signal(0);
  /** Diapositivas cuya voz no se pudo oír: siguen con su tiempo de lectura. */
  private readonly silent = signal<ReadonlySet<string>>(new Set());
  /** Duración que dio el reproductor, para los videos que no la tienen registrada. */
  private readonly measured = signal<ReadonlyMap<number, number>>(new Map());

  readonly muted = computed(() => this.preferences().muted);
  readonly captions = computed(() => this.preferences().captions);
  readonly slides = computed(() => this.route()?.slides ?? []);
  readonly slide = computed<LearningSlideView | null>(() => this.slides()[this.index()] ?? null);
  readonly isLast = computed(() => this.index() >= this.slides().length - 1);

  private readonly segments = computed<PlayerSegment[]>(() => {
    const slide = this.slide();
    if (!slide) return [];
    const measured = this.measured();
    return slideSegments(
      this.silent().has(slide.key) ? { ...slide, audio_url: null } : slide,
    ).map((segment) =>
      segment.kind === 'video' && !segment.seconds
        ? { ...segment, seconds: measured.get(segment.video.id) ?? 0 }
        : segment,
    );
  });
  readonly segment = computed<PlayerSegment | null>(
    () => this.segments()[this.segmentIndex()] ?? null,
  );
  /** Video que está de turno; `null` durante la voz o la lectura. */
  readonly videoId = computed(() => {
    const segment = this.segment();
    return segment?.kind === 'video' ? segment.video.id : null;
  });
  /** Video que se está viendo: ya no espera un toque para seguir. */
  readonly watchingId = computed(() =>
    this.phase() === 'playing' && !this.waiting() ? this.videoId() : null,
  );
  /** Loom no avisa cuándo pausa ni termina: ahí manda la persona. */
  readonly untracked = computed(() => {
    const segment = this.segment();
    return segment?.kind === 'video' && segment.video.video_source === 'LOOM';
  });
  readonly slideSeconds = computed(() =>
    this.segments().reduce((sum, segment) => sum + segment.seconds, 0),
  );
  readonly slideElapsed = computed(
    () =>
      this.segments()
        .slice(0, this.segmentIndex())
        .reduce((sum, segment) => sum + segment.seconds, 0) + this.elapsed(),
  );
  readonly slideRatio = computed(() => {
    const total = this.slideSeconds();
    if (this.waiting()) return 1;
    return total ? Math.min(1, this.slideElapsed() / total) : 0;
  });
  readonly remainingSeconds = computed(
    () =>
      Math.max(0, this.slideSeconds() - this.slideElapsed()) +
      this.slides()
        .slice(this.index() + 1)
        .reduce((sum, slide) => sum + slide.duration_seconds, 0),
  );

  readonly hasScript = computed(() => this.slides().some((slide) => slide.script.trim()));
  private readonly lines = computed(() => captionLines(this.slide()?.script ?? ''));
  readonly caption = computed(() => {
    const segment = this.segment();
    if (!segment || segment.kind === 'video') return '';
    return captionAt(this.lines(), segment.seconds ? this.elapsed() / segment.seconds : 0);
  });

  constructor() {
    this.voice.mute(this.muted());
    inject(DestroyRef).onDestroy(() => {
      this.leave();
      this.stopClock();
      this.voice.destroy();
    });
  }

  open(route: PlayerRoute): void {
    this.close();
    this.route.set(route);
    this.watched.set(new Set(route.watched));
    this.silent.set(new Set());
    this.index.set(route.resume?.index ?? 0);
    this.segmentIndex.set(0);
    this.elapsed.set(0);
    this.waiting.set(false);
    this.phase.set(route.resume ? 'resume' : 'intro');
  }

  /** Suelta la ruta abierta y deja guardado por dónde iba. */
  close(): void {
    this.leave();
    this.route.set(null);
  }

  /** Siempre desde un toque: ahí el celular permite el sonido. */
  start(at: PlayerPoint = { index: 0, seconds: 0 }): void {
    this.voice.unlock();
    this.phase.set('playing');
    this.enterSlide(at.index, at.seconds);
  }

  next(): void {
    if (this.phase() !== 'playing') return;
    if (this.isLast()) {
      this.finish();
      return;
    }
    this.saveLeaving();
    this.enterSlide(this.index() + 1);
  }

  previous(): void {
    if (this.phase() !== 'playing') return;
    this.saveLeaving();
    this.enterSlide(Math.max(0, this.index() - 1));
  }

  /** Desde el índice. */
  jump(index: number): void {
    if (this.phase() !== 'playing' || !this.slides()[index]) return;
    this.saveLeaving();
    this.enterSlide(index);
  }

  repeat(): void {
    if (this.phase() === 'playing') this.enterSlide(this.index());
  }

  toggle(): void {
    if (this.phase() !== 'playing') return;
    if (this.playing()) this.pause();
    else if (this.waiting()) this.repeat();
    else {
      this.playing.set(true);
      this.run();
    }
  }

  pause(): void {
    if (this.phase() !== 'playing' || !this.playing()) return;
    this.halt();
    this.save();
  }

  /** Cambió de app o cerró: guarda ya, sin esperar turno. */
  leave(): void {
    this.halt();
    if (this.phase() === 'playing' && this.route()) this.save(false, true);
    else this.saver.flush(true);
  }

  finish(): void {
    if (this.phase() !== 'playing') return;
    this.halt();
    this.save(true);
    this.phase.set('finished');
  }

  toggleMuted(): void {
    this.remember({ muted: !this.muted() });
    this.voice.mute(this.muted());
  }

  videoShape(videoId: number, ratio: number): void {
    if (this.shapes().get(videoId) !== ratio)
      this.shapes.update((all) => new Map(all).set(videoId, ratio));
  }

  isTall(videoId: number | null): boolean {
    return videoId !== null && this.shapeOf(videoId) < 1;
  }

  /** Mientras no se sepa, horizontal. */
  shapeOf(videoId: number): number {
    return this.shapes().get(videoId) ?? 16 / 9;
  }

  toggleCaptions(): void {
    this.remember({ captions: !this.captions() });
  }

  // ── Avisos del video ──────────────────────────────────────────────────────

  videoTime(seconds: number, duration = 0): void {
    const segment = this.segment();
    if (!this.inVideo() || segment?.kind !== 'video') return;
    if (!segment.seconds && duration > 0)
      this.measured.update((all) => new Map(all).set(segment.video.id, Math.round(duration)));
    this.tick(seconds);
  }

  /** Lo reprodujo la persona antes de su turno: la lección pasa a ese video. */
  videoRequested(videoId: number): void {
    if (this.phase() !== 'playing') return;
    const index = this.segments().findIndex(
      (segment) => segment.kind === 'video' && segment.video.id === videoId,
    );
    if (index < 0 || index === this.segmentIndex()) return;
    this.waiting.set(false);
    this.enterSegment(index);
  }

  videoEnded(): void {
    if (this.inVideo()) this.segmentEnded();
  }

  /** La persona pausó o siguió desde los controles del propio video. */
  videoPlaying(playing: boolean): void {
    if (!this.inVideo() || this.playing() === playing) return;
    this.playing.set(playing);
    if (playing) this.waiting.set(false);
    else this.save();
  }

  /** El video no se pudo ver: sigue con el que venga, o espera un toque. */
  videoFailed(): void {
    if (!this.inVideo()) return;
    if (this.segmentIndex() < this.segments().length - 1) {
      this.enterSegment(this.segmentIndex() + 1);
      return;
    }
    this.playing.set(false);
    this.waiting.set(true);
  }

  /** Series: para los videos que no avisan cuándo terminan. */
  markWatched(): void {
    const slide = this.slide();
    if (this.route()?.source === 'videos' && slide) this.completeVideo(slide);
  }

  // ── Por dentro ────────────────────────────────────────────────────────────

  private inVideo(): boolean {
    return this.phase() === 'playing' && this.segment()?.kind === 'video';
  }

  private enterSlide(index: number, seconds = 0): void {
    this.halt();
    this.index.set(index);
    this.waiting.set(false);
    this.textShown.set(false);
    this.retryVoice();
    const { segment, at } = locateSecond(this.segments(), seconds);
    this.enterSegment(segment, at);
    // Después de arrancar esta: el reproductor libre era el que ya la tenía cargada.
    this.voice.prepare(this.slides()[index + 1]?.audio_url ?? null);
    this.save();
  }

  private enterSegment(index: number, at = 0): void {
    this.voice.stop();
    this.stopClock();
    this.segmentIndex.set(index);
    this.elapsed.set(at);
    this.cue.update(({ nonce }) => ({ at, nonce: nonce + 1 }));
    this.playing.set(true);
    this.run();
  }

  private run(): void {
    const segment = this.segment();
    if (segment?.kind === 'voice') this.voice.play(segment.url, this.elapsed());
    if (segment?.kind === 'read') this.startClock(segment.seconds);
  }

  private halt(): void {
    this.playing.set(false);
    this.voice.pause();
    this.stopClock();
  }

  private startClock(until: number): void {
    this.stopClock();
    let last = performance.now();
    this.clock = setInterval(() => {
      const now = performance.now();
      const elapsed = this.elapsed() + (now - last) / 1000;
      last = now;
      this.tick(Math.min(elapsed, until));
      if (elapsed >= until) this.segmentEnded();
    }, TICK_MS);
  }

  private stopClock(): void {
    if (this.clock) clearInterval(this.clock);
    this.clock = null;
  }

  private tick(seconds: number): void {
    this.elapsed.set(seconds);
    if (this.playing() && Date.now() - this.savedAt >= SAVE_EVERY_MS) this.save();
  }

  private segmentEnded(): void {
    this.stopClock();
    if (this.segmentIndex() < this.segments().length - 1) {
      this.enterSegment(this.segmentIndex() + 1);
      return;
    }
    const slide = this.slide();
    if (!slide) return;
    if (this.route()?.source === 'videos') this.completeVideo(slide);
    if (slide.advance === 'auto') {
      this.next();
      return;
    }
    this.halt();
    this.waiting.set(true);
    this.save();
  }

  /** Volver a una diapositiva le da otra oportunidad a la voz que no cargó. */
  private retryVoice(): void {
    const key = this.slide()?.key;
    if (key && this.silent().has(key))
      this.silent.update((keys) => new Set([...keys].filter((item) => item !== key)));
  }

  /** Desde los controles del equipo solo sigue la voz que está de turno. */
  private voiceResumed(): void {
    if (this.phase() === 'playing' && this.segment()?.kind === 'voice') this.playing.set(true);
    else this.voice.pause();
  }

  private voiceFailed(): void {
    const slide = this.slide();
    if (!slide) return;
    const playing = this.playing();
    this.silent.update((keys) => new Set(keys).add(slide.key));
    this.enterSegment(0);
    if (!playing) this.halt();
  }

  private completeVideo(slide: LearningSlideView): void {
    const route = this.route();
    if (!route || !slide.video) return;
    this.watched.update((keys) => new Set(keys).add(slide.key));
    this.saver.saveVideo({
      video_id: slide.video.id,
      series_id: route.id,
      seconds_watched: slide.video.duration_seconds,
      completed: true,
    });
  }

  /** En una serie cada video tiene su avance: se guarda el que se deja. */
  private saveLeaving(): void {
    if (this.route()?.source === 'videos') this.save();
  }

  private save(finished = false, leaving = false): void {
    const route = this.route();
    const slide = this.slide();
    if (!route || !slide || this.phase() !== 'playing') return;
    this.savedAt = Date.now();
    const seconds = Math.min(86_400, Math.floor(this.slideElapsed()));
    if (route.source === 'slides') {
      this.saver.saveRoute(
        route.id,
        { slide_key: slide.key, seconds, ...(finished && { finished: true as const }) },
        leaving,
      );
    } else if (slide.video && seconds > 0) {
      this.saver.saveVideo(
        { video_id: slide.video.id, series_id: route.id, seconds_watched: seconds },
        leaving,
      );
    } else if (leaving) {
      this.saver.flush(true);
    }
  }

  private remember(change: Partial<Preferences>): void {
    this.preferences.update((current) => ({ ...current, ...change }));
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify(this.preferences()));
    } catch {
      // Sin almacenamiento la preferencia dura lo que dure el visor.
    }
  }
}
