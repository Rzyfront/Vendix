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
});
