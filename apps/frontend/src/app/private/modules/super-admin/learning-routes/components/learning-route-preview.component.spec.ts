import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { LearningRoutesAdminService } from '../../../../../shared/learning-routes/learning-routes-admin.service';
import type {
  LearningRouteDraft,
  LearningSlideInput,
  LearningVideo,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { EMPTY_EXAM, newTextSlide, videoBlock } from '../state/learning-route-doc';
import { LearningRouteEditorStore } from '../state/learning-route-editor.store';
import { LearningRoutePreviewComponent } from './learning-route-preview.component';

/** Un milisegundo de silencio: carga de verdad, sin red. */
const SOUND = 'data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQgAAACAgICAgICAgA==';

const clip = (extra: Partial<LearningVideo> = {}): LearningVideo => ({
  id: 4,
  title: 'Video',
  video_url: SOUND,
  video_source: 'DIRECT_S3',
  external_id: null,
  duration_seconds: 60,
  thumbnail_url: null,
  ...extra,
});

interface Slide {
  slide?: Partial<LearningSlideInput>;
  video?: LearningVideo;
  voice?: boolean;
}

describe('LearningRoutePreviewComponent (QUI-1503)', () => {
  let fixture: ComponentFixture<LearningRoutePreviewComponent>;
  let store: LearningRouteEditorStore;
  let play: jasmine.Spy;
  let pause: jasmine.Spy;

  async function open(...slides: Slide[]): Promise<void> {
    const route: LearningRouteDraft = {
      id: 7,
      slug: 'ruta',
      title: 'Ruta',
      summary: '',
      description: '',
      thumbnail_key: null,
      thumbnail_url: null,
      status: 'draft',
      has_unpublished_changes: false,
      published_version: null,
      published_at: null,
      industries: [],
      roles: [],
      duration_seconds: 0,
      updated_at: '2026-12-29T15:00:00.000Z',
      revision: 1,
      exam: EMPTY_EXAM,
      slides: slides.map(({ slide, video, voice }) => ({
        ...newTextSlide({
          script: 'Guion',
          ...(video && { kind: 'video' as const, video_id: video.id }),
          ...slide,
        }),
        image_url: null,
        video: video ?? null,
        audio_state: voice ? ('current' as const) : ('none' as const),
        audio_url: voice ? SOUND : null,
        audio_seconds: voice ? 9 : null,
        audio_voice: voice ? 'nova' : null,
        duration_seconds: 9,
      })),
    };
    TestBed.configureTestingModule({
      imports: [LearningRoutePreviewComponent],
      providers: [
        provideZonelessChangeDetection(),
        LearningRouteEditorStore,
        { provide: LearningRoutesAdminService, useValue: { get: () => of(route) } },
        { provide: AuthFacade, useValue: { userId: signal(null) } },
      ],
    });
    store = TestBed.inject(LearningRouteEditorStore);
    await store.load(7);
    fixture = TestBed.createComponent(LearningRoutePreviewComponent);
    fixture.detectChanges();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const button = () => root().querySelector<HTMLButtonElement>('[data-testid="preview-play"] button')!;
  const press = () => {
    button().click();
    fixture.detectChanges();
  };
  const voice = () => root().querySelector('audio')!;
  const video = () => root().querySelector('video')!;
  const notify = (element: HTMLElement, name: string) => {
    element.dispatchEvent(new Event(name));
    fixture.detectChanges();
  };
  const calls = (spy: jasmine.Spy, element: HTMLElement) =>
    spy.calls.all().filter((call) => call.object === element).length;

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-29T15:00:00Z'));
    // Nada suena ni avisa por su cuenta: los avisos los da cada prueba.
    play = spyOn(HTMLMediaElement.prototype, 'play').and.resolveTo();
    pause = spyOn(HTMLMediaElement.prototype, 'pause');
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    jasmine.clock().uninstall();
  });

  it('primero la voz y después el video subido, que arranca solo', async () => {
    await open({ video: clip(), voice: true }, {});
    press();
    expect(calls(play, voice())).toBe(1);
    expect(calls(play, video())).toBe(0);
    notify(voice(), 'ended');
    expect(calls(play, video())).toBe(1);
    notify(video(), 'ended');
    expect(store.selectedIndex()).toBe(1);
  });

  it('«Reproducir» parado en un video lo arranca y «Pausar» lo pausa', async () => {
    await open({ video: clip() }, {});
    expect(calls(play, video())).toBe(0);
    press();
    expect(calls(play, video())).toBe(1);
    expect(button().textContent).toContain('Pausar');
    const before = calls(pause, video());
    press();
    expect(calls(pause, video())).toBe(before + 1);
    expect(button().textContent).toContain('Reproducir');
  });

  it('pausar la voz no la devuelve al comienzo', async () => {
    const rewind = spyOnProperty(HTMLMediaElement.prototype, 'currentTime', 'set');
    await open({ voice: true }, {});
    press();
    expect(calls(rewind, voice())).toBe(1);
    press();
    press();
    expect(calls(play, voice())).toBe(2);
    expect(calls(rewind, voice())).toBe(1);
  });

  it('dos diapositivas seguidas con la misma voz suenan las dos', async () => {
    const rewind = spyOnProperty(HTMLMediaElement.prototype, 'currentTime', 'set');
    await open({ voice: true }, { voice: true }, {});
    press();
    notify(voice(), 'ended');
    expect(store.selectedIndex()).toBe(1);
    expect(calls(play, voice())).toBe(2);
    expect(calls(rewind, voice())).toBe(2);
    notify(voice(), 'ended');
    expect(store.selectedIndex()).toBe(2);
  });

  it('al terminar un video de YouTube pasa a la siguiente', async () => {
    await open({ video: clip({ video_source: 'YOUTUBE', external_id: 'abcdefghijk' }) }, {});
    press();
    const frame = root().querySelector('iframe')!;
    for (const state of [1, 0]) {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: frame.contentWindow,
          origin: 'https://www.youtube-nocookie.com',
          data: JSON.stringify({ event: 'onStateChange', info: state }),
        }),
      );
      fixture.detectChanges();
    }
    expect(store.selectedIndex()).toBe(1);
  });

  it('un video puesto como bloque se ve completo antes de avanzar', async () => {
    const slide = newTextSlide({ script: 'Guion' });
    slide.content.blocks.push(videoBlock(4));
    const content = {
      ...slide.content,
      blocks: slide.content.blocks.map((block) => (block.type === 'video' ? { ...block, video: clip() } : block)),
    };
    await open({ slide: { ...slide, content } }, {});
    press();
    jasmine.clock().tick(5_000);
    fixture.detectChanges();
    expect(store.selectedIndex()).toBe(0);
    expect(calls(play, video())).toBe(1);
    notify(video(), 'ended');
    expect(store.selectedIndex()).toBe(1);
  });

  it('pausar la lectura conserva lo que falta', async () => {
    await open({}, {});
    press();
    jasmine.clock().tick(3_000);
    press();
    jasmine.clock().tick(20_000);
    expect(store.selectedIndex()).toBe(0);
    press();
    jasmine.clock().tick(1_900);
    expect(store.selectedIndex()).toBe(0);
    jasmine.clock().tick(200);
    expect(store.selectedIndex()).toBe(1);
  });

  it('si la voz no carga, da tiempo de leer y sigue', async () => {
    await open({ voice: true }, {});
    press();
    notify(voice(), 'error');
    expect(store.selectedIndex()).toBe(0);
    jasmine.clock().tick(5_100);
    expect(store.selectedIndex()).toBe(1);
  });

  it('la que espera un toque no avanza sola y se puede repetir', async () => {
    await open({ slide: { advance: 'manual' }, voice: true }, {});
    press();
    notify(voice(), 'ended');
    expect(store.selectedIndex()).toBe(0);
    expect(button().textContent).toContain('Repetir');
    press();
    expect(calls(play, voice())).toBe(2);
    expect(button().textContent).toContain('Pausar');
  });

  it('Loom solo se carga al reproducir, y dice que no avisa cuándo termina', async () => {
    await open({ video: clip({ video_source: 'LOOM', external_id: '¿?' }) }, {});
    expect(root().querySelector('app-video-player')).toBeNull();
    expect(root().querySelector('[data-testid="preview-loom"]')).not.toBeNull();
    press();
    expect(root().querySelector('app-video-player')).not.toBeNull();
    press();
    expect(root().querySelector('app-video-player')).toBeNull();
  });
});
