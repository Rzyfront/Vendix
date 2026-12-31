import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { LearningVideo } from '../../../../../../shared/learning-routes/learning-routes.contract';
import { LearningVideoComponent } from './learning-video.component';

const video = (extra: Partial<LearningVideo> = {}): LearningVideo => ({
  id: 4,
  title: 'Video',
  video_url: 'data:video/mp4;base64,',
  video_source: 'DIRECT_S3',
  external_id: null,
  duration_seconds: 60,
  thumbnail_url: null,
  ...extra,
});

describe('LearningVideoComponent (QUI-1503)', () => {
  let fixture: ComponentFixture<LearningVideoComponent>;
  let failed: jasmine.Spy;
  let requested: jasmine.Spy;
  let posted: Array<Record<string, unknown>>;

  function mount(clip: LearningVideo, turn: boolean): void {
    fixture = TestBed.createComponent(LearningVideoComponent);
    failed = jasmine.createSpy('failed');
    requested = jasmine.createSpy('requested');
    posted = [];
    const component = fixture.componentInstance;
    component.failed.subscribe(failed);
    component.requested.subscribe(requested);
    (component as unknown as { post(payload: Record<string, unknown>): void }).post = (payload) =>
      posted.push(payload);
    fixture.componentRef.setInput('video', clip);
    fixture.componentRef.setInput('turn', turn);
    fixture.componentRef.setInput('playing', true);
    fixture.detectChanges();
  }
  const text = () => (fixture.nativeElement as HTMLElement).textContent;

  /** Lo que avisa YouTube desde su marco. */
  function youtube(state: number): void {
    const frame = (fixture.nativeElement as HTMLElement).querySelector('iframe')!;
    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame.contentWindow,
        origin: 'https://www.youtube-nocookie.com',
        data: JSON.stringify({ event: 'onStateChange', info: state }),
      }),
    );
  }

  beforeEach(() => {
    jasmine.clock().install();
    TestBed.configureTestingModule({ imports: [LearningVideoComponent] });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    jasmine.clock().uninstall();
  });

  it('un archivo que no carga lo dice y no deja el «Cargando» fijo', () => {
    mount(video(), true);
    const element = (fixture.nativeElement as HTMLElement).querySelector('video')!;
    element.dispatchEvent(new Event('loadstart'));
    fixture.detectChanges();
    expect(text()).toContain('Cargando video');
    element.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(failed).toHaveBeenCalled();
    expect(text()).toContain('No pudimos cargar este video');
    expect(text()).not.toContain('Cargando video');
  });

  it('reproducirlo antes de su turno lo pide; un aviso de algo ya pausado no', () => {
    mount(video(), false);
    const element = (fixture.nativeElement as HTMLElement).querySelector('video')!;
    const paused = spyOnProperty(element, 'paused').and.returnValue(true);
    element.dispatchEvent(new Event('play'));
    expect(requested).not.toHaveBeenCalled();
    paused.and.returnValue(false);
    element.dispatchEvent(new Event('play'));
    expect(requested).toHaveBeenCalledTimes(1);
  });

  it('si YouTube o Vimeo no responden, deja de esperar y lo dice', () => {
    // Sin identificador válido no hay marco: nadie contesta y no se usa la red.
    mount(video({ video_source: 'YOUTUBE', video_url: 'x', external_id: '¿?' }), true);
    jasmine.clock().tick(9_000);
    expect(failed).not.toHaveBeenCalled();
    jasmine.clock().tick(1_500);
    fixture.detectChanges();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(text()).toContain('No pudimos cargar este video');
  });

  it('«Repetir» vuelve a pedir el video de YouTube que no respondió', () => {
    mount(video({ video_source: 'YOUTUBE', video_url: 'x', external_id: 'abcdefghijk' }), true);
    const frame = (fixture.nativeElement as HTMLElement).querySelector('iframe')!;
    const reload = spyOn(frame, 'setAttribute').and.callThrough();
    jasmine.clock().tick(10_500);
    fixture.detectChanges();
    expect(text()).toContain('No pudimos cargar este video');
    expect(reload).not.toHaveBeenCalled();

    fixture.componentRef.setInput('cue', { at: 0, nonce: 1 });
    fixture.detectChanges();
    expect(reload).toHaveBeenCalledOnceWith('src', frame.getAttribute('src')!);
    expect(text()).not.toContain('No pudimos cargar este video');
    jasmine.clock().tick(10_500);
    expect(failed).toHaveBeenCalledTimes(2);
  });

  it('Loom no avisa nada: no se da por caído', () => {
    mount(video({ video_source: 'LOOM', video_url: 'x', external_id: '¿?' }), true);
    jasmine.clock().tick(30_000);
    expect(failed).not.toHaveBeenCalled();
  });

  it('YouTube: tocarlo antes de su turno lo pide; si arranca tarde y ya no le toca, se pausa', () => {
    const clip = video({ video_source: 'YOUTUBE', video_url: 'x', external_id: 'abcdefghijk' });
    mount(clip, false);
    youtube(5);
    youtube(1);
    expect(requested).toHaveBeenCalledTimes(1);
    TestBed.resetTestingModule();

    TestBed.configureTestingModule({ imports: [LearningVideoComponent] });
    mount(clip, true);
    youtube(5);
    fixture.componentRef.setInput('turn', false);
    fixture.detectChanges();
    posted = [];
    youtube(1);
    expect(requested).not.toHaveBeenCalled();
    expect(posted).toEqual([{ event: 'command', func: 'pauseVideo', args: [] }]);
  });

  describe('la forma del video (QUI-1542)', () => {
    const host = () => fixture.nativeElement as HTMLElement;
    const shapes = () => {
      const seen: number[] = [];
      fixture.componentInstance.shape.subscribe((ratio) => seen.push(ratio));
      return seen;
    };

    it('uno propio dice la suya; el editor, que no la pide, conserva el cuadro 16:9', () => {
      for (const fit of [true, false]) {
        mount(video(), false);
        fixture.componentRef.setInput('fit', fit);
        fixture.detectChanges();
        const seen = shapes();
        const element = host().querySelector('video')!;
        spyOnProperty(element, 'videoWidth').and.returnValue(720);
        spyOnProperty(element, 'videoHeight').and.returnValue(1280);
        element.dispatchEvent(new Event('loadedmetadata'));
        fixture.detectChanges();
        expect(seen).toEqual(fit ? [9 / 16] : []);
        expect(host().style.getPropertyValue('--video-ratio')).toBe(fit ? '0.5625' : '');
        expect(!!host().querySelector('.aspect-video')).toBe(!fit);
      }
    });

    it('Vimeo la contesta en dos mensajes', () => {
      mount(video({ video_source: 'VIMEO', video_url: 'x', external_id: '123' }), false);
      fixture.componentRef.setInput('fit', true);
      fixture.detectChanges();
      const seen = shapes();
      const answer = (data: Record<string, unknown>) =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source: host().querySelector('iframe')!.contentWindow,
            origin: 'https://player.vimeo.com',
            data: JSON.stringify(data),
          }),
        );
      answer({ event: 'ready' });
      expect(posted).toContain({ method: 'getVideoWidth' });
      answer({ method: 'getVideoWidth', value: 1080 });
      expect(seen).toEqual([]);
      answer({ method: 'getVideoHeight', value: 1920 });
      expect(seen).toEqual([1080 / 1920]);
    });

    it('YouTube: solo se pregunta en el visor, y sin respuesta queda horizontal', async () => {
      const ask = spyOn(window, 'fetch').and.rejectWith(new Error('sin red'));
      const clip = video({ video_source: 'YOUTUBE', video_url: 'x', external_id: 'abcdefghijk' });
      mount(clip, false);
      expect(ask).not.toHaveBeenCalled();
      const seen = shapes();
      fixture.componentRef.setInput('fit', true);
      fixture.detectChanges();
      await Promise.resolve();
      expect(ask).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([]);
      expect(host().style.getPropertyValue('--video-ratio')).toContain('1.77');
    });
  });
});
