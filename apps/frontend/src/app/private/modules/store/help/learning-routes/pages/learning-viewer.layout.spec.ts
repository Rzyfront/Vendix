import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import type {
  LearningBlock,
  LearningRouteView,
  LearningSlideView,
  LearningVideo,
} from '../../../../../../shared/learning-routes/learning-routes.contract';
import { LearningRoutesService } from '../../../../../../shared/learning-routes/learning-routes.service';
import { FullscreenService } from '../../../../../../shared/services/fullscreen.service';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';
import { LearningPathsService } from '../../learning-paths/services/learning-paths.service';
import { LearningViewerPage } from './learning-viewer.page';

type Shape = 'wide' | 'tall';
type Source = 'DIRECT_S3' | 'YOUTUBE';
type Layout = LearningSlideView['layout'];

const LAYOUTS: Layout[] = ['text_only', 'image_right', 'image_left', 'image_top', 'image_full'];
/** Lo que deja libre el navegador en un celular de 360 y en uno de 390. */
const UPRIGHT = [[360, 640], [390, 664]] as const;
const LYING = [[740, 300], [844, 340]] as const;
const IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

/** Dos segundos de color plano, de 64×36 y de 36×64. */
const FILES: Record<Shape, string> = {
  wide: 'data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAT4EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggQ67AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDFXQYxMYXZmNjMuMS4xMDFEiYhAn0AAAAAAABZUrmvXrgEAAAAAAABO14EBc8WI7/gvAFrEkxecgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QL68IA4JCwgUC6gSSagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAxc3PVY8CLY8WI7/gvAFrEkxdnyKBFo4dFTkNPREVSRIeTTGF2YzYzLjEuMTAxIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDIuMDAwMDAwMDAwAB9DtnVCg+eBAKO+gQAAgBADAJ0BKkAAJAAARwiFhYiFhIgCAgJ1qgIG5jzCCmNnhYD+/43k//20D/9tA//bQP/toH+N5vNasQCjvoEAyIAQAwCdASpAACQAAEcIhYWIhYSIAgICdaoCBuY8wgpjZ4WA/v+N5P/9tA//bQP/20D/7aB/jebzWrEAo76BAZCAEAMAnQEqQAAkAABHCIWFiIWEiAICAnWqAgbmPMIKY2eFgP7/jeT//bQP/20D/9tA/+2gf43m81qxAKO+gQJYgBADAJ0BKkAAJAAARwiFhYiFhIgCAgJ1qgIG5jzCCmNnhYD+/43k//20D/9tA//bQP/toH+N5vNasQCjvoEDIIAQAwCdASpAACQAAEcIhYWIhYSIAgICdaoCBuY8wgpjZ4WA/v+N5P/9tA//bQP/20D/7aB/jebzWrEAo76BA+iAEAMAnQEqQAAkAABHCIWFiIWEiAICAnWqAgbmPMIKY2eFgP7/jeT//bQP/20D/9tA/+2gf43m81qxAKO+gQSwgBADAJ0BKkAAJAAARwiFhYiFhIgCAgJ1qgIG5jzCCmNnhYD+/43k//20D/9tA//bQP/toH+N5vNasQCjvoEFeIAQAwCdASpAACQAAEcIhYWIhYSIAgICdaoCBuY8wgpjZ4WA/v+N5P/9tA//bQP/20D/7aB/jebzWrEAo76BBkCAEAMAnQEqQAAkAABHCIWFiIWEiAICAnWqAgbmPMIKY2eFgP7/jeT//bQP/20D/9tA/+2gf43m81qxAKO+gQcIgBADAJ0BKkAAJAAARwiFhYiFhIgCAgJ1qgIG5jzCCmNnhYD+/43k//20D/9tA//bQP/toH+N5vNasQAcU7trQLi7j7OBALeK94EB8YIBsfCBA7uPs4HIt4r3gQHxggGx8IFDu5CzggGQt4r3gQHxggGx8IGDu5CzggJYt4r3gQHxggGx8IHDu5GzggMgt4v3gQHxggGx8IIBA7uRs4ID6LeL94EB8YIBsfCCAUO7kbOCBLC3i/eBAfGCAbHwggGDu5GzggV4t4v3gQHxggGx8IIBw7uRs4IGQLeL94EB8YIBsfCCAgO7kbOCBwi3i/eBAfGCAbHwggJD',
  tall: 'data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAT4EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggQ67AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDFXQYxMYXZmNjMuMS4xMDFEiYhAn0AAAAAAABZUrmvXrgEAAAAAAABO14EBc8WI2Nu6JjhbTyOcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QL68IA4JCwgSS6gUCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAxc3PVY8CLY8WI2Nu6JjhbTyNnyKBFo4dFTkNPREVSRIeTTGF2YzYzLjEuMTAxIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDIuMDAwMDAwMDAwAB9DtnVCg+eBAKO+gQAAgBADAJ0BKiQAQAAARwiFhYiFhIgCAgJ1qgIG5jzCCmNnhYD+/43k//20D/9tA//bQP/toH+N5vNasQCjvoEAyIAQAwCdASokAEAAAEcIhYWIhYSIAgICdaoCBuY8wgpjZ4WA/v+N5P/9tA//bQP/20D/7aB/jebzWrEAo76BAZCAEAMAnQEqJABAAABHCIWFiIWEiAICAnWqAgbmPMIKY2eFgP7/jeT//bQP/20D/9tA/+2gf43m81qxAKO+gQJYgBADAJ0BKiQAQAAARwiFhYiFhIgCAgJ1qgIG5jzCCmNnhYD+/43k//20D/9tA//bQP/toH+N5vNasQCjvoEDIIAQAwCdASokAEAAAEcIhYWIhYSIAgICdaoCBuY8wgpjZ4WA/v+N5P/9tA//bQP/20D/7aB/jebzWrEAo76BA+iAEAMAnQEqJABAAABHCIWFiIWEiAICAnWqAgbmPMIKY2eFgP7/jeT//bQP/20D/9tA/+2gf43m81qxAKO+gQSwgBADAJ0BKiQAQAAARwiFhYiFhIgCAgJ1qgIG5jzCCmNnhYD+/43k//20D/9tA//bQP/toH+N5vNasQCjvoEFeIAQAwCdASokAEAAAEcIhYWIhYSIAgICdaoCBuY8wgpjZ4WA/v+N5P/9tA//bQP/20D/7aB/jebzWrEAo76BBkCAEAMAnQEqJABAAABHCIWFiIWEiAICAnWqAgbmPMIKY2eFgP7/jeT//bQP/20D/9tA/+2gf43m81qxAKO+gQcIgBADAJ0BKiQAQAAARwiFhYiFhIgCAgJ1qgIG5jzCCmNnhYD+/43k//20D/9tA//bQP/toH+N5vNasQAcU7trQLi7j7OBALeK94EB8YIBsfCBA7uPs4HIt4r3gQHxggGx8IFDu5CzggGQt4r3gQHxggGx8IGDu5CzggJYt4r3gQHxggGx8IHDu5GzggMgt4v3gQHxggGx8IIBA7uRs4ID6LeL94EB8YIBsfCCAUO7kbOCBLC3i/eBAfGCAbHwggGDu5GzggV4t4v3gQHxggGx8IIBw7uRs4IGQLeL94EB8YIBsfCCAgO7kbOCBwi3i/eBAfGCAbHwggJD',
};

const clip = (source: Source, shape: Shape): LearningVideo => ({
  id: 4,
  title: 'Video',
  video_url: source === 'YOUTUBE' ? 'https://youtu.be/abcdefghijk' : FILES[shape],
  video_source: source,
  external_id: source === 'YOUTUBE' ? 'abcdefghijk' : null,
  duration_seconds: 60,
  thumbnail_url: null,
});

const TEXT: LearningBlock[] = [
  { id: 't', type: 'title', text: 'Cómo cobrar una venta' },
  { id: 'p', type: 'text', text: 'Abre la caja, busca el producto y toca Cobrar. '.repeat(3) },
];

/** `inline`: el video va entre el texto; si no, es el de la diapositiva. */
function slide(source: Source, layout: Layout, inline: boolean, shape: Shape): LearningSlideView {
  return {
    key: 'a',
    position: 1,
    kind: inline ? 'text' : 'video',
    title: 'Cobrar',
    content: {
      version: 1,
      theme: 'surface',
      blocks: inline
        ? [...TEXT, { id: 'v', type: 'video', video_id: 4, video: clip(source, shape) }]
        : TEXT,
    },
    layout,
    effect: 'none',
    advance: 'manual',
    image_url: inline ? IMAGE : null,
    image_alt: '',
    video: inline ? null : clip(source, shape),
    script: 'Hola.',
    audio_url: null,
    audio_seconds: null,
    duration_seconds: 60,
  };
}

const view = (slides: LearningSlideView[]): LearningRouteView => ({
  id: 7,
  slug: 'ejemplo',
  title: 'Ruta de ejemplo',
  summary: '',
  description: '',
  version: 1,
  thumbnail_url: null,
  industries: [],
  roles: [],
  slide_count: slides.length,
  duration_seconds: 60,
  has_exam: false,
  published_at: '2026-12-29T00:00:00.000Z',
  rating: { average: null, count: 0 },
  progress: {
    status: 'not_started',
    resume: null,
    remaining_seconds: 60,
    finished_at: null,
    updated_at: null,
  },
  slides,
  exam: null,
  exam_result: null,
});

describe('LearningViewerPage: el video usa todo el espacio en el celular (QUI-1542)', () => {
  const frame = window.frameElement as HTMLElement | null;
  const original = frame?.getAttribute('style') ?? null;
  let fixture: ComponentFixture<LearningViewerPage>;
  let toggle: jasmine.Spy;
  let supported: boolean;
  let shape: Shape;

  const find = <T extends Element = HTMLElement>(selector: string) =>
    document.querySelector<T>(`.lv ${selector}`);
  const box = (selector: string) => find(selector)!.getBoundingClientRect();
  const video = () => box('app-learning-video');
  const settle = async () => {
    await fixture.whenStable();
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  };
  async function resize([width, height]: readonly [number, number]): Promise<void> {
    if (!frame) return;
    frame.style.width = `${width}px`;
    frame.style.height = `${height}px`;
    await settle();
    expect([innerWidth, innerHeight]).toEqual([width, height]);
  }

  async function play(
    item: LearningSlideView,
    size: readonly [number, number],
    ...following: LearningSlideView[]
  ): Promise<void> {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [LearningViewerPage],
      providers: [
        {
          provide: LearningRoutesService,
          useValue: { get: () => of(view([item, ...following])), list: () => of(null), saveProgress: () => of({}) },
        },
        { provide: LearningPathsService, useValue: { list: () => of([]) } },
        { provide: PanelHistoryService, useValue: { back: () => undefined } },
        { provide: Router, useValue: { navigateByUrl: () => undefined } },
        {
          provide: FullscreenService,
          useValue: {
            isFullscreenSupported: () => supported,
            isFullscreenSignal: { asReadonly: () => () => false },
            toggleFullscreen: toggle,
            exitFullscreen: () => Promise.resolve(),
          },
        },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { data: {} }, paramMap: of(convertToParamMap({ id: '7' })) },
        },
      ],
    });
    fixture = TestBed.createComponent(LearningViewerPage);
    await resize(size);
    find('[data-testid="viewer-start"]')!.click();
    await settle();
    const element = find<HTMLVideoElement>('video');
    if (element && element.readyState < element.HAVE_METADATA)
      await new Promise((done) => element.addEventListener('loadedmetadata', done, { once: true }));
    // Un bloque empieza por el tiempo de lectura: tocarlo pasa al video.
    if (item.kind === 'text')
      (fixture.componentInstance as unknown as { player: { videoRequested(id: number): void } })
        .player.videoRequested(4);
    await settle();
  }

  /** Los botones caben en la pantalla y ninguno queda encima del video. */
  function expectClear(context: string): void {
    const clip = video();
    for (const button of document.querySelectorAll('.lv-main button, .lv-caption')) {
      const { left, right, top, bottom, width } = button.getBoundingClientRect();
      if (!width) continue;
      const label = `${context}: ${button.getAttribute('data-testid')}`;
      expect(left >= -0.5 && right <= innerWidth + 0.5).withContext(`${label} a lo ancho`).toBeTrue();
      expect(top >= -0.5 && bottom <= innerHeight + 0.5).withContext(`${label} a lo alto`).toBeTrue();
      const apart =
        right <= clip.left + 1 || left >= clip.right - 1 || bottom <= clip.top + 1 || top >= clip.bottom - 1;
      expect(apart).withContext(`${label} tapa el video`).toBeTrue();
    }
  }

  beforeEach(() => {
    if (!frame) pending('necesita el marco de Karma para cambiar el tamaño');
    localStorage.removeItem('vendix_learning_viewer');
    supported = true;
    toggle = jasmine.createSpy('toggleFullscreen').and.resolveTo();
    spyOn(HTMLMediaElement.prototype, 'play').and.resolveTo();
    spyOn(window, 'fetch').and.callFake(async () =>
      Response.json(shape === 'tall' ? { width: 113, height: 200 } : { width: 200, height: 113 }),
    );
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    if (original === null) frame?.removeAttribute('style');
    else frame?.setAttribute('style', original);
  });

  for (const source of ['DIRECT_S3', 'YOUTUBE'] as Source[])
    for (const inline of [false, true])
      it(`${source}, ${inline ? 'entre el texto' : 'de la diapositiva'}: llena el celular en todos los diseños`, async () => {
        for (const layout of LAYOUTS)
          for (shape of ['wide', 'tall'] as Shape[]) {
            const ratio = shape === 'tall' ? 9 / 16 : 16 / 9;
            for (const [index, upright] of UPRIGHT.entries()) {
              await play(slide(source, layout, inline, shape), upright);
              for (const size of [upright, LYING[index]]) {
                await resize(size);
                const context = `${layout} ${shape} ${size.join('×')}`;
                const stage = box('.lv-stage');
                const { width, height } = video();
                expect(width / height).withContext(`${context} forma`).toBeCloseTo(ratio, 1);
                const most = Math.min(stage.width, stage.height * ratio);
                expect(width).withContext(`${context} ancho`).toBeGreaterThan(most - 1.5);
                if (size === upright && shape === 'wide')
                  expect(width)
                    .withContext(`${context} borde a borde`)
                    .toBeCloseTo(document.documentElement.clientWidth, 0);
                if (size !== upright)
                  expect(stage.height).withContext(`${context} alto`).toBeCloseTo(innerHeight, 0);
                const clip = video();
                expect(clip.top).withContext(`${context} arriba`).toBeGreaterThan(stage.top - 1.5);
                expect(clip.bottom).withContext(`${context} abajo`).toBeLessThan(stage.bottom + 1.5);
                if (size === upright && shape === 'wide')
                  expect(box('.ls-title').top).withContext(`${context} texto`).toBeGreaterThan(clip.bottom - 1);
                expectClear(context);
              }
            }
          }
      }, 60_000);

  it('al girar es el mismo reproductor: no se vuelve a cargar', async () => {
    shape = 'wide';
    for (const source of ['DIRECT_S3', 'YOUTUBE'] as Source[]) {
      await play(slide(source, 'image_right', false, shape), UPRIGHT[1]);
      const player = find('video, .lv iframe')!;
      if (player instanceof HTMLVideoElement) {
        const placed = new Promise((done) => player.addEventListener('seeked', done, { once: true }));
        player.currentTime = 1;
        await placed;
      }
      // Quitar o mover su nodo es lo que lo haría empezar de nuevo.
      const moved: Node[] = [];
      const watcher = new MutationObserver((changes) =>
        moved.push(...changes.flatMap(({ removedNodes }) => [...removedNodes])),
      );
      watcher.observe(document.body, { childList: true, subtree: true });
      await resize(LYING[1]);
      await resize(UPRIGHT[1]);
      watcher.disconnect();
      expect(moved.some((node) => node.contains(player))).toBeFalse();
      expect(find('video, .lv iframe')).toBe(player);
      if (player instanceof HTMLVideoElement) expect(player.currentTime).toBeCloseTo(1, 1);
    }
  });

  it('acostado, «Ver el texto» lo pone al lado y vuelve al video en grande', async () => {
    shape = 'wide';
    await play(slide('DIRECT_S3', 'image_top', false, shape), LYING[1]);
    const big = video().width;
    expect(getComputedStyle(find('.ls-title')!).visibility).toBe('hidden');
    find('[data-testid="viewer-text"]')!.click();
    await settle();
    expect(getComputedStyle(find('.ls-title')!).visibility).toBe('visible');
    expect(box('.ls-title').left).toBeGreaterThan(video().right - 1);
    expect(video().width).toBeLessThan(big);
    find('[data-testid="viewer-text"]')!.click();
    await settle();
    expect(video().width).toBeCloseTo(big, 0);
  });

  it('parado, el video horizontal deja leer el texto debajo, sin botón de más', async () => {
    shape = 'wide';
    await play(slide('DIRECT_S3', 'image_right', false, shape), UPRIGHT[0]);
    expect(box('.ls-title').top).toBeGreaterThan(video().bottom - 1);
    expect(box('[data-testid="viewer-text"]').width).toBe(0);
  });

  it('en computador el texto sigue al lado y el video vertical se ve más grande que antes', async () => {
    shape = 'tall';
    await play(slide('DIRECT_S3', 'image_right', false, shape), [1366, 768]);
    expect(getComputedStyle(find('.ls-title')!).visibility).toBe('visible');
    expect(box('.ls-title').right).toBeLessThan(video().left + 1);
    expect(video().height).toBeCloseTo(box('.lv-stage').height, 0);
    expect(box('[data-testid="viewer-text"]').width).toBe(0);
  });

  it('parado, el video entre un texto largo se ve completo y el texto se lee debajo', async () => {
    shape = 'wide';
    for (const layout of LAYOUTS) {
      const item = slide('DIRECT_S3', layout, true, shape);
      const long = { id: 'l', type: 'text', text: 'Revisa el total antes de cobrar. '.repeat(40) } as LearningBlock;
      item.content.blocks.splice(2, 0, long);
      await play(item, UPRIGHT[0]);
      const stage = box('.lv-stage');
      const clip = video();
      expect(clip.top).withContext(layout).toBeGreaterThan(stage.top - 1.5);
      expect(clip.bottom).withContext(layout).toBeLessThan(stage.bottom + 1.5);
      const over = document.elementFromPoint(clip.left + clip.width / 2, clip.top + clip.height / 2);
      expect(over?.closest('app-learning-video')).withContext(`${layout} a la vista`).not.toBeNull();
      const title = box('.ls-title');
      expect(title.top).withContext(`${layout} texto`).toBeGreaterThan(clip.bottom - 1);
      const read = document.elementFromPoint(title.left + 5, title.top + title.height / 2);
      expect(read?.closest('.ls-title')).withContext(`${layout} se lee`).not.toBeNull();
    }
  });

  it('en iPhone, pantalla completa abre el video de turno y no el de una vecina ni el principal', async () => {
    supported = false;
    shape = 'wide';
    const opened: HTMLVideoElement[] = [];
    const prototype = HTMLVideoElement.prototype as unknown as { webkitEnterFullscreen?: () => void };
    const native = Object.getOwnPropertyDescriptor(prototype, 'webkitEnterFullscreen');
    Object.defineProperty(prototype, 'webkitEnterFullscreen', {
      configurable: true,
      value(this: HTMLVideoElement) {
        opened.push(this);
      },
    });
    try {
      // La segunda lleva su video y otro entre el texto.
      const second = slide('DIRECT_S3', 'image_top', false, shape);
      second.key = 'b';
      second.video = { ...clip('DIRECT_S3', shape), id: 5 };
      second.content.blocks = [
        ...TEXT,
        { id: 'v', type: 'video', video_id: 6, video: { ...clip('DIRECT_S3', shape), id: 6 } },
      ];
      await play(slide('DIRECT_S3', 'image_top', false, shape), UPRIGHT[0], second);
      const player = (fixture.componentInstance as unknown as {
        player: { next(): void; videoRequested(id: number): void };
      }).player;
      const [first, main, inline] = document.querySelectorAll<HTMLVideoElement>('.lv video');
      const open = () => find('[data-testid="viewer-fullscreen"]')!.click();
      open();
      player.next();
      await settle();
      open();
      player.videoRequested(6);
      await settle();
      open();
      expect(inline).toBeDefined();
      expect(opened.map((video) => [first, main, inline].indexOf(video))).toEqual([0, 1, 2]);
    } finally {
      if (native) Object.defineProperty(prototype, 'webkitEnterFullscreen', native);
      else delete prototype.webkitEnterFullscreen;
    }
  });

  it('acostado por pantalla completa, vuelve a girar cuando sigue un video vertical', async () => {
    shape = 'wide';
    const lock = jasmine.createSpy('lock').and.resolveTo();
    const unlock = jasmine.createSpy('unlock');
    const orientation = screen.orientation as unknown as Record<string, unknown>;
    Object.defineProperty(orientation, 'lock', { configurable: true, value: lock });
    Object.defineProperty(orientation, 'unlock', { configurable: true, value: unlock });
    try {
      const wide = { ...slide('DIRECT_S3', 'image_top', false, 'wide'), key: 'b' };
      wide.video = { ...clip('DIRECT_S3', 'wide'), id: 5 };
      const tall = { ...slide('DIRECT_S3', 'image_top', false, 'tall'), key: 'c' };
      tall.video = { ...clip('DIRECT_S3', 'tall'), id: 6 };
      await play(slide('DIRECT_S3', 'image_top', false, shape), UPRIGHT[0], wide, tall);
      find('[data-testid="viewer-fullscreen"]')!.click();
      await settle();
      expect(lock).toHaveBeenCalledOnceWith('landscape');
      const player = (fixture.componentInstance as unknown as { player: { next(): void } }).player;
      player.next();
      await settle();
      expect(unlock).not.toHaveBeenCalled();
      player.next();
      await settle();
      const last = [...document.querySelectorAll<HTMLVideoElement>('.lv video')].at(-1)!;
      if (last.readyState < last.HAVE_METADATA)
        await new Promise((done) => last.addEventListener('loadedmetadata', done, { once: true }));
      await settle();
      expect(unlock).toHaveBeenCalledTimes(1);
    } finally {
      delete orientation['lock'];
      delete orientation['unlock'];
    }
  });

  it('el botón de pantalla completa sale donde el navegador la permite', async () => {
    shape = 'tall';
    await play(slide('DIRECT_S3', 'image_top', false, shape), UPRIGHT[0]);
    find('[data-testid="viewer-fullscreen"]')!.click();
    expect(toggle).toHaveBeenCalledTimes(1);

    supported = false;
    await play(slide('YOUTUBE', 'image_top', false, shape), UPRIGHT[0]);
    expect(find('[data-testid="viewer-fullscreen"]')).toBeNull();
  });
});
