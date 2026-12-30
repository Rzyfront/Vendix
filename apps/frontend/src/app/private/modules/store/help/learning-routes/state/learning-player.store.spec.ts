import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import type { LearningSlideView } from '../../../../../../shared/learning-routes/learning-routes.contract';
import { LearningRoutesService } from '../../../../../../shared/learning-routes/learning-routes.service';
import { LearningPathsService } from '../../learning-paths/services/learning-paths.service';
import { LearningPlayerStore } from './learning-player.store';
import type { PlayerRoute } from './player-route';
import { ProgressSaver } from './progress-saver';

/** Un `<audio>` que suena cuando la prueba lo dice. */
class FakeAudio extends EventTarget {
  static all: FakeAudio[] = [];
  static refuse = false;
  preload = '';
  muted = false;
  ended = false;
  error: object | null = null;
  paused = true;
  currentTime = 0;
  loads: string[] = [];
  private source: string | null = null;
  constructor() {
    super();
    FakeAudio.all.push(this);
  }
  set src(value: string) {
    this.source = value;
    this.error = null;
    this.currentTime = 0;
  }
  getAttribute(): string | null {
    return this.source;
  }
  removeAttribute(): void {
    this.source = null;
  }
  load(): void {
    if (this.source) this.loads.push(this.source);
  }
  play(): Promise<void> {
    if (FakeAudio.refuse) return Promise.reject(new DOMException('no', 'NotAllowedError'));
    this.paused = false;
    if (this.error) return Promise.reject(new DOMException('no', 'NotSupportedError'));
    return Promise.resolve();
  }
  fail(): void {
    this.error = {};
    this.dispatchEvent(new Event('error'));
  }
  pause(): void {
    this.paused = true;
  }
  at(seconds: number): void {
    this.currentTime = seconds;
    this.dispatchEvent(new Event('timeupdate'));
  }
  static playing(url: string): FakeAudio {
    const found = FakeAudio.all.find((audio) => audio.getAttribute() === url && !audio.paused);
    if (!found) throw new Error(`No suena ${url}`);
    return found;
  }
}

const voice = (key: string) => `https://media.example.test/${key}.mp3`;
const slide = (key: string, extra: Partial<LearningSlideView> = {}): LearningSlideView => ({
  key,
  position: 1,
  kind: 'text',
  title: key,
  content: { version: 1, theme: 'surface', blocks: [] },
  layout: 'text_only',
  effect: 'fade',
  advance: 'auto',
  image_url: null,
  image_alt: '',
  video: null,
  script: 'Hola. Adiós.',
  audio_url: voice(key),
  audio_seconds: 10,
  duration_seconds: 10,
  ...extra,
});
const clip = (id: number, source = 'DIRECT_S3') => ({
  id,
  title: `Video ${id}`,
  video_url: 'https://media.example.test/v.mp4',
  video_source: source,
  external_id: null,
  duration_seconds: 60,
  thumbnail_url: null,
});
const route = (slides: LearningSlideView[], extra: Partial<PlayerRoute> = {}): PlayerRoute => ({
  source: 'slides',
  id: 7,
  title: 'Ejemplo',
  summary: '',
  thumbnail_url: null,
  duration_seconds: 30,
  slides,
  resume: null,
  version: 1,
  exam: null,
  exam_result: null,
  watched: [],
  ...extra,
});

describe('LearningPlayerStore (QUI-1503)', () => {
  let store: LearningPlayerStore;
  let saveRoute: jasmine.Spy;
  let saveVideo: jasmine.Spy;
  const realAudio = window.Audio;

  beforeEach(() => {
    localStorage.removeItem('vendix_learning_viewer');
    FakeAudio.all = [];
    FakeAudio.refuse = false;
    window.Audio = FakeAudio as unknown as typeof Audio;
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-29T12:00:00Z'));
    saveRoute = jasmine.createSpy('saveRoute').and.returnValue(of({}));
    saveVideo = jasmine.createSpy('saveVideo').and.returnValue(of({}));
    TestBed.configureTestingModule({
      providers: [
        ProgressSaver,
        LearningPlayerStore,
        { provide: LearningRoutesService, useValue: { saveProgress: saveRoute } },
        { provide: LearningPathsService, useValue: { saveProgress: saveVideo } },
      ],
    });
    store = TestBed.inject(LearningPlayerStore);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    jasmine.clock().uninstall();
    window.Audio = realAudio;
    localStorage.removeItem('vendix_learning_viewer');
  });

  it('no suena nada hasta tocar «Empezar»', () => {
    store.open(route([slide('a')]));
    expect(store.phase()).toBe('intro');
    expect(FakeAudio.all.length).toBe(0);
    expect(saveRoute).not.toHaveBeenCalled();
  });

  it('avanza sola con la voz, con la siguiente ya cargada en el otro reproductor', () => {
    store.open(route([slide('a'), slide('b'), slide('c')]));
    store.start();
    const first = FakeAudio.playing(voice('a'));
    expect(FakeAudio.all.length).toBe(2);
    const spare = FakeAudio.all.find((audio) => audio !== first)!;
    expect(spare.loads).toEqual([voice('b')]);

    first.at(5);
    expect(store.slideRatio()).toBe(0.5);
    expect(store.caption()).toBe('Adiós.');
    first.dispatchEvent(new Event('ended'));

    expect(store.index()).toBe(1);
    expect(FakeAudio.playing(voice('b'))).toBe(spare);
    expect(first.loads).toEqual([voice('c')]);
  });

  it('pausa, sigue donde iba, repite y se devuelve', () => {
    store.open(route([slide('a'), slide('b')]));
    store.start();
    store.next();
    const audio = FakeAudio.playing(voice('b'));
    audio.at(4);
    store.toggle();
    expect(audio.paused).toBeTrue();
    expect(saveRoute.calls.mostRecent().args[1]).toEqual({ slide_key: 'b', seconds: 4 });
    store.toggle();
    expect(audio.paused).toBeFalse();
    expect(audio.currentTime).toBe(4);
    store.repeat();
    expect(audio.currentTime).toBe(0);
    store.previous();
    expect(store.index()).toBe(0);
    expect(store.playing()).toBeTrue();
  });

  it('continúa en el segundo guardado, y «desde el principio» guarda la primera', () => {
    store.open(route([slide('a'), slide('b')], { resume: { index: 1, seconds: 6 } }));
    expect(store.phase()).toBe('resume');
    store.start({ index: 1, seconds: 6 });
    expect(FakeAudio.playing(voice('b')).currentTime).toBe(6);
    store.start();
    expect(saveRoute.calls.mostRecent().args[1]).toEqual({ slide_key: 'a', seconds: 0 });
  });

  it('manual: espera un toque; tocar reproducir la repite', () => {
    store.open(route([slide('a', { advance: 'manual' }), slide('b')]));
    store.start();
    FakeAudio.playing(voice('a')).dispatchEvent(new Event('ended'));
    expect(store.index()).toBe(0);
    expect(store.waiting()).toBeTrue();
    expect(store.slideRatio()).toBe(1);
    store.toggle();
    expect(store.waiting()).toBeFalse();
    expect(store.playing()).toBeTrue();
  });

  it('sin voz da tiempo de leer y sigue', () => {
    store.open(route([slide('a', { audio_url: null, script: '' }), slide('b')]));
    const now = spyOn(performance, 'now').and.returnValue(0);
    store.start();
    now.and.returnValue(4000);
    jasmine.clock().tick(250);
    expect(store.index()).toBe(0);
    now.and.returnValue(5100);
    jasmine.clock().tick(250);
    expect(store.index()).toBe(1);
  });

  it('una voz que no carga no detiene la ruta', () => {
    store.open(route([slide('a'), slide('b')]));
    store.start();
    FakeAudio.playing(voice('a')).dispatchEvent(new Event('error'));
    expect(store.segment()?.kind).toBe('read');
    expect(store.playing()).toBeTrue();
  });

  it('una voz que falló al precargarse se pide otra vez, y si vuelve a fallar da tiempo de leer', () => {
    store.open(route([slide('a'), slide('b'), slide('c')]));
    store.start();
    const spare = FakeAudio.all.find((audio) => audio.getAttribute() === voice('b'))!;
    spare.fail();
    expect(store.index()).toBe(0);
    expect(store.segment()?.kind).toBe('voice');

    FakeAudio.playing(voice('a')).dispatchEvent(new Event('ended'));
    expect(store.index()).toBe(1);
    expect(spare.error).toBeNull();
    expect(FakeAudio.playing(voice('b'))).toBe(spare);

    spare.fail();
    expect(store.segment()?.kind).toBe('read');
    expect(store.playing()).toBeTrue();
    store.repeat();
    expect(store.segment()?.kind).toBe('voice');
  });

  it('una voz que el navegador rechaza sin avisar tampoco detiene la ruta', async () => {
    store.open(route([slide('a'), slide('b')]));
    store.start();
    spyOn(FakeAudio.prototype, 'play').and.rejectWith(new DOMException('no', 'NotSupportedError'));
    store.next();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.index()).toBe(1);
    expect(store.segment()?.kind).toBe('read');
    expect(store.playing()).toBeTrue();
  });

  it('una voz que se queda cargando sin avisar da tiempo de leer, y al repetir se pide otra vez', () => {
    store.open(route([slide('a'), slide('b')]));
    store.start();
    const audio = FakeAudio.playing(voice('a'));
    jasmine.clock().tick(9_000);
    audio.at(1);
    jasmine.clock().tick(9_000);
    expect(store.segment()?.kind).toBe('voice');

    jasmine.clock().tick(1_000);
    expect(store.index()).toBe(0);
    expect(store.segment()?.kind).toBe('read');
    expect(store.playing()).toBeTrue();
    expect(audio.getAttribute()).toBeNull();

    store.repeat();
    expect(store.segment()?.kind).toBe('voice');
    expect(FakeAudio.playing(voice('a'))).toBe(audio);
  });

  it('una voz en pausa no cuenta como colgada', () => {
    store.open(route([slide('a'), slide('b')]));
    store.start();
    store.pause();
    jasmine.clock().tick(30_000);
    expect(store.segment()?.kind).toBe('voice');
    expect(store.playing()).toBeFalse();
  });

  it('si el navegador no deja sonar, queda en pausa esperando un toque', async () => {
    store.open(route([slide('a')]));
    FakeAudio.refuse = true;
    store.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.playing()).toBeFalse();
  });

  it('recuerda el silencio y los subtítulos', () => {
    store.open(route([slide('a')]));
    store.start();
    store.toggleMuted();
    store.toggleCaptions();
    expect(FakeAudio.all.every((audio) => audio.muted)).toBeTrue();
    const again = TestBed.runInInjectionContext(() => new LearningPlayerStore());
    expect(again.muted()).toBeTrue();
    expect(again.captions()).toBeFalse();
  });

  it('después de la voz sigue el video, y al terminarlo la siguiente', () => {
    store.open(route([slide('a', { kind: 'video', video: clip(4) }), slide('b')]));
    store.start();
    expect(store.videoId()).toBeNull();
    FakeAudio.playing(voice('a')).dispatchEvent(new Event('ended'));
    expect(store.videoId()).toBe(4);
    store.videoTime(30);
    expect(store.slideElapsed()).toBe(40);
    store.videoPlaying(false);
    expect(saveRoute.calls.mostRecent().args[1]).toEqual({ slide_key: 'a', seconds: 40 });
    store.videoEnded();
    expect(store.index()).toBe(1);
  });

  it('un video sin duración registrada continúa donde iba y aprende cuánto dura', () => {
    const unknown = { ...clip(4), duration_seconds: 0 };
    store.open(
      route([slide('a', { kind: 'video', video: unknown, audio_url: null })], {
        resume: { index: 0, seconds: 42 },
      }),
    );
    store.start({ index: 0, seconds: 42 });
    expect(store.cue().at).toBe(42);
    store.videoTime(50, 100.2);
    expect(store.slideRatio()).toBe(0.5);
  });

  it('tocar el video mientras habla la voz pasa al video', () => {
    store.open(route([slide('a', { kind: 'video', video: clip(4) }), slide('b')]));
    store.start();
    const audio = FakeAudio.playing(voice('a'));
    store.videoRequested(99);
    expect(store.videoId()).toBeNull();
    store.videoRequested(4);
    expect(store.videoId()).toBe(4);
    expect(audio.paused).toBeTrue();
  });

  it('un video que no carga le da paso al siguiente de la misma diapositiva', () => {
    const block = { id: 'v', type: 'video' as const, video_id: 5, video: clip(5) };
    store.open(
      route([
        slide('a', {
          kind: 'video',
          video: clip(4),
          audio_url: null,
          content: { version: 1, theme: 'surface', blocks: [block] },
        }),
      ]),
    );
    store.start();
    store.videoFailed();
    expect(store.videoId()).toBe(5);
    store.videoFailed();
    expect(store.waiting()).toBeTrue();
  });

  it('al terminar lo marca una vez y no se devuelve con avisos tardíos', () => {
    store.open(route([slide('a', { kind: 'video', video: clip(4), audio_url: null })]));
    store.start();
    store.videoEnded();
    expect(store.phase()).toBe('finished');
    expect(saveRoute.calls.mostRecent().args).toEqual([
      7,
      { slide_key: 'a', seconds: 0, finished: true },
      false,
    ]);
    const saves = saveRoute.calls.count();
    store.videoEnded();
    store.videoTime(3);
    expect(saveRoute.calls.count()).toBe(saves);
  });

  it('al cambiar de app guarda ya, aunque otro guardado vaya en camino, y sin persona ni tienda', () => {
    saveRoute.and.returnValue(new Subject());
    store.open(route([slide('a'), slide('b')]));
    store.start();
    FakeAudio.playing(voice('a')).at(3);
    store.leave();
    expect(store.playing()).toBeFalse();
    expect(saveRoute.calls.mostRecent().args).toEqual([7, { slide_key: 'a', seconds: 3 }, true]);
  });

  it('si una llamada o los audífonos pausan la voz, el visor también se pausa y sigue con ella', () => {
    store.open(route([slide('a'), slide('b')]));
    store.start();
    const audio = FakeAudio.playing(voice('a'));
    audio.at(4);
    audio.pause();
    audio.dispatchEvent(new Event('pause'));
    expect(store.playing()).toBeFalse();
    expect(saveRoute.calls.mostRecent().args[1]).toEqual({ slide_key: 'a', seconds: 4 });

    audio.paused = false;
    audio.dispatchEvent(new Event('play'));
    expect(store.playing()).toBeTrue();
  });

  it('terminar la voz también dispara una pausa y no detiene el visor', () => {
    store.open(route([slide('a'), slide('b')]));
    store.start();
    const audio = FakeAudio.playing(voice('a'));
    audio.ended = true;
    audio.paused = true;
    audio.dispatchEvent(new Event('pause'));
    expect(store.playing()).toBeTrue();
  });

  it('al salir del visor también guarda', () => {
    store.open(route([slide('a')]));
    store.start();
    FakeAudio.playing(voice('a')).at(8);
    TestBed.resetTestingModule();
    expect(saveRoute.calls.mostRecent().args).toEqual([7, { slide_key: 'a', seconds: 8 }, true]);
  });

  it('sin conexión reintenta lo más nuevo y no pierde que ya había terminado', () => {
    const saver = TestBed.inject(ProgressSaver);
    saveRoute.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
    saver.saveRoute(7, { slide_key: 'b', seconds: 9, finished: true });
    expect(saver.failing()).toBeTrue();
    saver.saveRoute(7, { slide_key: 'a', seconds: 0 });
    saveRoute.calls.reset();
    saveRoute.and.returnValue(of({}));
    jasmine.clock().tick(8000);
    expect(saveRoute).toHaveBeenCalledOnceWith(
      7,
      { slide_key: 'a', seconds: 0, finished: true },
      false,
    );
    expect(saver.failing()).toBeFalse();
  });

  it('un rechazo definitivo no se reintenta', () => {
    const saver = TestBed.inject(ProgressSaver);
    saveRoute.and.returnValue(throwError(() => new HttpErrorResponse({ status: 404 })));
    saver.saveRoute(7, { slide_key: 'a', seconds: 1 });
    jasmine.clock().tick(20_000);
    expect(saveRoute).toHaveBeenCalledTimes(1);
    expect(saver.failing()).toBeFalse();
  });

  it('un rechazo definitivo al reintentar quita el aviso de sin conexión', () => {
    const saver = TestBed.inject(ProgressSaver);
    saveRoute.and.returnValue(throwError(() => new HttpErrorResponse({ status: 0 })));
    saver.saveRoute(7, { slide_key: 'a', seconds: 1 });
    expect(saver.failing()).toBeTrue();
    saveRoute.and.returnValue(throwError(() => new HttpErrorResponse({ status: 404 })));
    jasmine.clock().tick(8000);
    expect(saver.failing()).toBeFalse();
  });

  it('con la suscripción vencida lo intenta una sola vez, también al salir', () => {
    const saver = TestBed.inject(ProgressSaver);
    saveRoute.and.returnValue(
      throwError(
        () => new HttpErrorResponse({ status: 402, error: { error_code: 'SUBSCRIPTION_009' } }),
      ),
    );
    store.open(route([slide('a'), slide('b')]));
    store.start();
    expect(saver.refused()).toBeTrue();
    store.next();
    // La voz avanza: si no, a los 10 s contaría como colgada.
    for (const second of [3, 6, 9]) {
      jasmine.clock().tick(7_000);
      FakeAudio.playing(voice('b')).at(second);
    }
    store.leave();
    expect(saveRoute).toHaveBeenCalledTimes(1);
  });

  describe('series anteriores de solo video', () => {
    const series = () =>
      route(
        [1, 2].map((id) =>
          slide(`video-${id}`, { kind: 'video', video: clip(id), audio_url: null, script: '' }),
        ),
        { source: 'videos', id: 3 },
      );

    it('guarda los segundos de cada video donde siempre, y lo completa al terminar', () => {
      store.open(series());
      store.start();
      expect(saveVideo).not.toHaveBeenCalled();
      store.videoTime(20);
      store.next();
      expect(saveVideo.calls.mostRecent().args[0]).toEqual({
        video_id: 1,
        series_id: 3,
        seconds_watched: 20,
      });
      expect(store.watched().size).toBe(0);
      store.videoEnded();
      expect(saveVideo.calls.mostRecent().args[0]).toEqual({
        video_id: 2,
        series_id: 3,
        seconds_watched: 60,
        completed: true,
      });
      expect(store.phase()).toBe('finished');
      expect(saveRoute).not.toHaveBeenCalled();
    });

    it('un video sin avisos se puede marcar como visto a mano', () => {
      store.open(series());
      store.start();
      store.markWatched();
      expect(store.watched().has('video-1')).toBeTrue();
      expect(saveVideo.calls.mostRecent().args[0].completed).toBeTrue();
    });
  });
});
