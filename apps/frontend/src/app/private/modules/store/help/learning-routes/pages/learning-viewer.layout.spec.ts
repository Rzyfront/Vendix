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

const clip = (source: Source): LearningVideo => ({
  id: 4,
  title: 'Video',
  video_url: source === 'YOUTUBE' ? 'https://youtu.be/abcdefghijk' : 'data:video/mp4;base64,',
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
function slide(source: Source, layout: Layout, inline: boolean): LearningSlideView {
  return {
    key: 'a',
    position: 1,
    kind: inline ? 'text' : 'video',
    title: 'Cobrar',
    content: {
      version: 1,
      theme: 'surface',
      blocks: inline
        ? [...TEXT, { id: 'v', type: 'video', video_id: 4, video: clip(source) }]
        : TEXT,
    },
    layout,
    effect: 'none',
    advance: 'manual',
    image_url: inline ? IMAGE : null,
    image_alt: '',
    video: inline ? null : clip(source),
    script: 'Hola.',
    audio_url: null,
    audio_seconds: null,
    duration_seconds: 60,
  };
}

const view = (item: LearningSlideView): LearningRouteView => ({
  id: 7,
  slug: 'ejemplo',
  title: 'Ruta de ejemplo',
  summary: '',
  description: '',
  version: 1,
  thumbnail_url: null,
  industries: [],
  roles: [],
  slide_count: 1,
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
  slides: [item],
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

  async function play(item: LearningSlideView, size: readonly [number, number]): Promise<void> {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [LearningViewerPage],
      providers: [
        {
          provide: LearningRoutesService,
          useValue: { get: () => of(view(item)), list: () => of(null), saveProgress: () => of({}) },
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
    if (element) {
      Object.defineProperty(element, 'videoWidth', { value: shape === 'tall' ? 720 : 1280 });
      Object.defineProperty(element, 'videoHeight', { value: shape === 'tall' ? 1280 : 720 });
      element.dispatchEvent(new Event('loadedmetadata'));
    }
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
              await play(slide(source, layout, inline), upright);
              for (const size of [upright, LYING[index]]) {
                await resize(size);
                const context = `${layout} ${shape} ${size.join('×')}`;
                const stage = box('.lv-stage');
                const { width, height } = video();
                expect(width / height).withContext(`${context} forma`).toBeCloseTo(ratio, 1);
                const most = Math.min(stage.width, stage.height * ratio);
                expect(width).withContext(`${context} ancho`).toBeGreaterThan(most - 1.5);
                if (size === upright && shape === 'wide')
                  expect(width).withContext(`${context} borde a borde`).toBeCloseTo(innerWidth, 0);
                if (size !== upright)
                  expect(stage.height).withContext(`${context} alto`).toBeCloseTo(innerHeight, 0);
                if (!inline || size !== upright || shape === 'tall') expectClear(context);
              }
            }
          }
      }, 60_000);

  it('al girar es el mismo reproductor: no se vuelve a cargar', async () => {
    shape = 'wide';
    for (const source of ['DIRECT_S3', 'YOUTUBE'] as Source[]) {
      await play(slide(source, 'image_right', false), UPRIGHT[1]);
      const player = find('video, .lv iframe')!;
      const reloaded = jasmine.createSpy('reloaded');
      player.addEventListener(source === 'YOUTUBE' ? 'load' : 'emptied', reloaded);
      await resize(LYING[1]);
      await resize(UPRIGHT[1]);
      expect(find('video, .lv iframe')).toBe(player);
      expect(reloaded).not.toHaveBeenCalled();
    }
  });

  it('acostado, «Ver el texto» lo pone al lado y vuelve al video en grande', async () => {
    shape = 'wide';
    await play(slide('DIRECT_S3', 'image_top', false), LYING[1]);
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
    await play(slide('DIRECT_S3', 'image_right', false), UPRIGHT[0]);
    expect(box('.ls-title').top).toBeGreaterThan(video().bottom - 1);
    expect(box('[data-testid="viewer-text"]').width).toBe(0);
  });

  it('en computador el texto sigue al lado y el video vertical se ve más grande que antes', async () => {
    shape = 'tall';
    await play(slide('DIRECT_S3', 'image_right', false), [1366, 768]);
    expect(getComputedStyle(find('.ls-title')!).visibility).toBe('visible');
    expect(box('.ls-title').right).toBeLessThan(video().left + 1);
    expect(video().height).toBeCloseTo(box('.lv-stage').height, 0);
    expect(box('[data-testid="viewer-text"]').width).toBe(0);
  });

  it('el botón de pantalla completa sale donde el navegador la permite', async () => {
    shape = 'tall';
    await play(slide('DIRECT_S3', 'image_top', false), UPRIGHT[0]);
    find('[data-testid="viewer-fullscreen"]')!.click();
    expect(toggle).toHaveBeenCalledTimes(1);

    supported = false;
    await play(slide('YOUTUBE', 'image_top', false), UPRIGHT[0]);
    expect(find('[data-testid="viewer-fullscreen"]')).toBeNull();
  });
});
