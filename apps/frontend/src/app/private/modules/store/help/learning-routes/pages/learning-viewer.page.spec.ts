import { HttpErrorResponse } from '@angular/common/http';
import { Component, input } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of, throwError } from 'rxjs';
import type {
  LearningExamInput,
  LearningRouteView,
  LearningSlideView,
} from '../../../../../../shared/learning-routes/learning-routes.contract';
import { LearningRoutesService } from '../../../../../../shared/learning-routes/learning-routes.service';
import { LEARNING_VIEWER_PANEL } from '../../../../../../shared/learning-routes/learning-viewer-panel';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';
import { LearningPathsService } from '../../learning-paths/services/learning-paths.service';
import { LearningViewerPage } from './learning-viewer.page';

@Component({
  selector: 'app-fake-community',
  template: `<p data-testid="community">{{ routeId() }}|{{ slideKey() }}|{{ slideTitle() }}</p>
    <textarea data-testid="question"></textarea>`,
})
class FakeCommunityComponent {
  readonly routeId = input.required<number>();
  readonly slideKey = input<string | null>(null);
  readonly slideTitle = input<string | null>(null);
}

const slide = (key: string, position: number): LearningSlideView => ({
  key,
  position,
  kind: 'text',
  title: `Título ${key}`,
  content: {
    version: 1,
    theme: 'surface',
    blocks: [{ id: 't', type: 'title', text: `<b>Texto ${key}</b>` }],
  },
  layout: 'text_only',
  effect: 'fade',
  advance: 'manual',
  image_url: null,
  image_alt: '',
  video: null,
  script: `Guion de ${key}.`,
  audio_url: null,
  audio_seconds: null,
  duration_seconds: 5,
});

const view = (extra: Partial<LearningRouteView> = {}): LearningRouteView => ({
  id: 7,
  slug: 'ejemplo',
  title: 'Ruta de ejemplo',
  summary: 'Un resumen',
  description: '',
  version: 2,
  thumbnail_url: null,
  industries: [],
  roles: [],
  slide_count: 3,
  duration_seconds: 15,
  has_exam: false,
  published_at: '2026-12-29T00:00:00.000Z',
  rating: { average: null, count: 0 },
  progress: {
    status: 'not_started',
    resume: null,
    remaining_seconds: 15,
    finished_at: null,
    updated_at: null,
  },
  slides: [slide('a', 1), slide('b', 2), slide('c', 3)],
  exam: null,
  exam_result: null,
  ...extra,
});

const EXAM = {
  questions: ['q1', 'q2', 'q3'].map((id) => ({ id, question: `¿${id}?`, options: ['Sí', 'No'] })),
};

describe('LearningViewerPage (QUI-1503)', () => {
  let fixture: ComponentFixture<LearningViewerPage>;
  let routes: jasmine.SpyObj<LearningRoutesService>;
  let paths: jasmine.SpyObj<LearningPathsService>;
  let back: jasmine.Spy;

  const at = <T extends HTMLElement>(id: string) =>
    document.querySelector<T>(`[data-testid="${id}"]`);
  const tap = async (id: string) => {
    at(id)!.click();
    await fixture.whenStable();
  };
  const key = async (name: string, target: EventTarget = document.body) => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
    await fixture.whenStable();
  };
  const count = () => at('viewer-index-toggle')?.textContent?.trim();

  async function open(
    route = view(),
    { panel = false, source = 'slides' as 'slides' | 'videos' } = {},
  ): Promise<void> {
    routes.get.and.returnValue(of(route));
    TestBed.configureTestingModule({
      imports: [LearningViewerPage],
      providers: [
        { provide: LearningRoutesService, useValue: routes },
        { provide: LearningPathsService, useValue: paths },
        { provide: PanelHistoryService, useValue: { back } },
        { provide: Router, useValue: { navigateByUrl: jasmine.createSpy('navigateByUrl') } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { data: { source } },
            paramMap: new BehaviorSubject(convertToParamMap({ id: '7' })),
          },
        },
        ...(panel ? [{ provide: LEARNING_VIEWER_PANEL, useValue: FakeCommunityComponent }] : []),
      ],
    });
    fixture = TestBed.createComponent(LearningViewerPage);
    await fixture.whenStable();
  }

  beforeEach(() => {
    localStorage.removeItem('vendix_learning_viewer');
    routes = jasmine.createSpyObj('LearningRoutesService', ['list', 'get', 'saveProgress', 'answerExam']);
    routes.list.and.returnValue(of({ for_you: [], your_industry: [], others: [] }));
    routes.saveProgress.and.returnValue(of(view().progress));
    paths = jasmine.createSpyObj('LearningPathsService', ['list', 'get', 'saveProgress']);
    paths.list.and.returnValue(of([]));
    paths.saveProgress.and.returnValue(of({}));
    back = jasmine.createSpy('back');
  });

  afterEach(() => localStorage.removeItem('vendix_learning_viewer'));

  it('empieza con «Empezar», se ve sobre todo el panel y carga solo la vecina', async () => {
    await open();
    expect(fixture.nativeElement.parentElement).toBe(document.body);
    expect(at('viewer-intro')).not.toBeNull();
    await tap('viewer-start');
    expect(at('viewer-intro')).toBeNull();
    expect(count()).toBe('1 de 3');
    expect(document.querySelectorAll('app-learning-slide').length).toBe(2);
    expect(at('viewer-caption')!.textContent).toBe('Guion de a.');
  });

  it('el texto de una diapositiva se muestra como texto, nunca como HTML', async () => {
    await open();
    await tap('viewer-start');
    const title = document.querySelector('app-learning-slide h2')!;
    expect(title.textContent).toBe('<b>Texto a</b>');
    expect(title.querySelector('b')).toBeNull();
  });

  it('se maneja con el teclado', async () => {
    await open();
    await tap('viewer-start');
    await key('ArrowRight');
    expect(count()).toBe('2 de 3');
    await key('ArrowLeft');
    expect(count()).toBe('1 de 3');
    await key(' ');
    expect(at('viewer-toggle')!.getAttribute('aria-label')).toBe('Reproducir');
    await key('m');
    expect(at('viewer-mute')!.getAttribute('aria-label')).toBe('Activar el sonido');
    await key('c');
    expect(at('viewer-caption')).toBeNull();
    await key('Escape');
    expect(back).toHaveBeenCalledOnceWith('/admin/help/learning-routes');
  });

  it('se desliza y se toca a los lados', async () => {
    await open();
    await tap('viewer-start');
    const stage = at('viewer-stage')!;
    const { left, width, top } = stage.getBoundingClientRect();
    const send = (type: string, x: number, pointerType = 'touch') =>
      stage.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 1,
          isPrimary: true,
          pointerType,
          clientX: left + width * x,
          clientY: top + 20,
          bubbles: true,
        }),
      );
    spyOn(stage, 'setPointerCapture');
    send('pointerdown', 0.8);
    send('pointermove', 0.3);
    send('pointerup', 0.3);
    await fixture.whenStable();
    expect(count()).toBe('2 de 3');
    send('pointerdown', 0.9);
    send('pointerup', 0.9);
    await fixture.whenStable();
    expect(count()).toBe('3 de 3');
    send('pointerdown', 0.1, 'mouse');
    send('pointerup', 0.1, 'mouse');
    await fixture.whenStable();
    expect(count()).toBe('2 de 3');
  });

  it('quien la dejó en la 2 ve la pregunta al volver y continúa en la 2', async () => {
    const progress: LearningRouteView['progress'] = {
      status: 'in_progress',
      resume: { slide_key: 'b', position: 2, title: 'Título b', seconds: 1 },
      remaining_seconds: 9,
      finished_at: null,
      updated_at: '2026-12-29T00:00:00.000Z',
    };
    await open(view({ progress }));
    expect(at('viewer-resume')!.textContent).toContain('«Título b»');
    await tap('viewer-continue');
    expect(count()).toBe('2 de 3');
    expect(routes.saveProgress.calls.mostRecent().args[1]).toEqual({ slide_key: 'b', seconds: 1 });
  });

  it('el índice lleva a cualquier diapositiva', async () => {
    await open();
    await tap('viewer-start');
    await tap('viewer-index-toggle');
    at('viewer-index')!.querySelectorAll('button')[2].click();
    await fixture.whenStable();
    expect(count()).toBe('3 de 3');
    expect(at('viewer-index')).toBeNull();
  });

  it('al terminar celebra y ofrece el repaso, con «Ahora no» igual de visible', async () => {
    await open(view({ exam: EXAM }));
    await tap('viewer-start');
    for (let step = 0; step < 3; step += 1) await tap('viewer-next');
    expect(at('viewer-finished')!.textContent).toContain('¡Terminaste la ruta!');
    expect(routes.saveProgress.calls.mostRecent().args[1].finished).toBeTrue();
    expect(at('viewer-exam-offer')!.textContent).toContain('¿Quieres repasar? Son 3 preguntas');
    expect(at('viewer-exam-skip')!.className).toBe(at('viewer-exam-start')!.className);
    await tap('viewer-exam-skip');
    expect(at('viewer-exam-offer')).toBeNull();
    expect(routes.answerExam).not.toHaveBeenCalled();
    // Quien se arrepiente lo tiene a la mano, y al verla de nuevo se le ofrece otra vez.
    expect(at('viewer-exam-again')!.textContent!.trim()).toBe('Hacer el repaso');
    await tap('viewer-exam-again');
    expect(at('viewer-exam')).not.toBeNull();
  });

  it('el repaso: una pregunta por pantalla, respuesta al instante, resultado y repetir', async () => {
    routes.answerExam.and.callFake((_id: number, sent: LearningExamInput) =>
      of({
        answers: sent.answers.map(({ question_id, option }) => ({
          question_id,
          is_correct: option === 0,
          correct_option: 0,
          explanation: `Porque ${question_id}`,
        })),
        result:
          sent.answers.length === 3
            ? { version: 2, correct: 2, total: 3, completed_at: '2026-12-29T00:00:00.000Z' }
            : null,
      }),
    );
    await open(view({ exam: EXAM }));
    await tap('viewer-start');
    for (let step = 0; step < 3; step += 1) await tap('viewer-next');
    const saves = routes.saveProgress.calls.count();
    await tap('viewer-exam-start');

    const exam = () => at('viewer-exam')!;
    const click = async (text: string) => {
      const button = [...exam().querySelectorAll('button')].find((item) =>
        item.textContent!.trim().startsWith(text),
      )!;
      button.click();
      await fixture.whenStable();
    };
    await click('No');
    expect(exam().textContent).toContain('Porque q1');
    expect(exam().textContent).not.toContain('¿q2?');
    await click('Siguiente pregunta');
    await click('Sí');
    expect(exam().textContent).toContain('¡Correcto!');
    await click('Siguiente pregunta');
    await click('Sí');
    expect(routes.answerExam.calls.mostRecent().args).toEqual([
      7,
      {
        version: 2,
        answers: [
          { question_id: 'q1', option: 1 },
          { question_id: 'q2', option: 0 },
          { question_id: 'q3', option: 0 },
        ],
      },
    ]);
    await click('Ver resultado');
    expect(exam().textContent).toContain('2 de 3');
    await click('Repetir');
    expect(exam().textContent).toContain('Pregunta 1 de 3');
    expect(routes.saveProgress.calls.count()).toBe(saves);
    await click('Salir del repaso');
    expect(at('viewer-exam-offer')!.textContent).toContain('acertaste 2 de 3');
  });

  it('si la ruta se retiró durante el repaso no pide tocar otra vez', async () => {
    routes.answerExam.and.returnValue(throwError(() => new HttpErrorResponse({ status: 404 })));
    await open(view({ exam: EXAM }));
    await tap('viewer-start');
    for (let step = 0; step < 3; step += 1) await tap('viewer-next');
    await tap('viewer-exam-start');
    at('viewer-exam')!.querySelector<HTMLElement>('.lx-option')!.click();
    await fixture.whenStable();
    expect(at('viewer-exam')!.textContent).toContain('ya no está disponible');
    expect(at('viewer-exam')!.textContent).not.toContain('Tócala otra vez');
  });

  it('con la suscripción vencida dice que el avance no se guarda', async () => {
    routes.saveProgress.and.returnValue(
      throwError(
        () => new HttpErrorResponse({ status: 402, error: { error_code: 'SUBSCRIPTION_009' } }),
      ),
    );
    await open();
    await tap('viewer-start');
    expect(at('viewer-refused')!.textContent).toContain('Tu avance no se guarda');
    for (let step = 0; step < 3; step += 1) await tap('viewer-next');
    expect(at('viewer-not-saved')).not.toBeNull();
    expect(routes.saveProgress).toHaveBeenCalledTimes(1);
  });

  it('sin comunidad no deja un espacio vacío; con ella recibe la diapositiva que se ve', async () => {
    await open();
    expect(at('viewer-panel-toggle')).toBeNull();
    TestBed.resetTestingModule();

    await open(view(), { panel: true });
    await tap('viewer-start');
    if (!at('viewer-panel')) await tap('viewer-panel-toggle');
    await tap('viewer-next');
    expect(at('community')!.textContent).toBe('7|b|Título b');
  });

  it('escribir pausa la ruta, y cerrar el panel no borra lo escrito', async () => {
    await open(view(), { panel: true });
    await tap('viewer-start');
    if (at('viewer-panel-toggle')!.getAttribute('aria-expanded') !== 'true') await tap('viewer-panel-toggle');
    if (at('viewer-toggle')!.getAttribute('aria-label') === 'Reproducir') await tap('viewer-toggle');
    const field = at<HTMLTextAreaElement>('question')!;
    field.value = '¿Cómo la muevo?';
    field.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await fixture.whenStable();
    expect(at('viewer-toggle')!.getAttribute('aria-label')).toBe('Reproducir');

    await tap('viewer-panel-toggle');
    expect(getComputedStyle(at('viewer-panel')!).display).toBe('none');
    await tap('viewer-panel-toggle');
    expect(getComputedStyle(at('viewer-panel')!).display).not.toBe('none');
    expect(at<HTMLTextAreaElement>('question')!.value).toBe('¿Cómo la muevo?');
  });

  it('al terminar invita a calificar si los comentarios están cerrados', async () => {
    await open(view(), { panel: true });
    await tap('viewer-start');
    for (let step = 0; step < 3; step += 1) await tap('viewer-next');
    if (at('viewer-panel-toggle')!.getAttribute('aria-expanded') === 'true') {
      expect(at('viewer-rate')).toBeNull();
      await tap('viewer-panel-toggle');
    }
    await tap('viewer-rate');
    expect(at('viewer-panel-toggle')!.getAttribute('aria-expanded')).toBe('true');
    expect(at('viewer-rate')).toBeNull();
  });

  it('una ruta que ya no está lo dice y deja volver', async () => {
    await open();
    routes.get.and.returnValue(throwError(() => new Error('404')));
    (fixture.componentInstance as unknown as { load(): void }).load();
    await fixture.whenStable();
    expect(document.querySelector('.lv [role="alert"]')!.textContent).toContain(
      'No pudimos abrir esta ruta',
    );
  });

  it('una serie anterior se abre en el mismo visor, donde iba', async () => {
    const video = (id: number) => ({
      id,
      title: `Video ${id}`,
      slug: `v${id}`,
      summary: null,
      video_url: 'https://www.loom.com/share/abc123',
      video_source: 'LOOM' as const,
      external_id: 'abc123',
      duration_seconds: 60,
      thumbnail_url: null,
    });
    paths.get.and.returnValue(
      of({
        id: 7,
        title: 'Serie',
        slug: 'serie',
        summary: null,
        items: [
          { position: 1, video: video(1), article: null, progress: { seconds_watched: 60, completed: true } },
          { position: 2, video: video(2), article: null, progress: null },
        ],
      }),
    );
    await open(view(), { source: 'videos' });
    expect(routes.get).not.toHaveBeenCalled();
    expect(at('viewer-resume')!.textContent).toContain('el video');
    expect(at('viewer-resume')!.textContent).toContain('«Video 2»');
  });
});
