import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
import { parseApiError } from '../../../core/utils/parse-api-error';
import { DialogService } from '../../components/dialog/dialog.service';
import { ToastService } from '../../components/toast/toast.service';
import { LearningComment, LearningCommunity, LearningQuestion } from '../learning-routes.contract';
import { LearningCommunityPanelComponent } from './learning-community-panel.component';
import { LearningCommunityService } from './learning-community.service';

registerLocaleData(localeEsCO, 'es-CO');

const comment = (over: Partial<LearningComment> = {}): LearningComment => ({
  id: 'c1',
  author: { alias: 'Colibrí 7' },
  body: 'Muy clara.',
  stars: 5,
  created_at: '2026-12-29T15:00:00.000Z',
  mine: false,
  ...over,
});
const question = (over: Partial<LearningQuestion> = {}): LearningQuestion => ({
  id: 'q1',
  author: { alias: 'Tucán 361' },
  slide_key: 'k',
  slide_title: 'Mesas',
  body: '¿Cómo muevo la mesa?',
  answer: null,
  created_at: '2026-12-29T15:00:00.000Z',
  answered_at: null,
  mine: true,
  ...over,
});

describe('LearningCommunityPanelComponent (QUI-1503)', () => {
  let api: jasmine.SpyObj<LearningCommunityService>;
  let confirm: jasmine.Spy;
  let fixture: ComponentFixture<LearningCommunityPanelComponent>;
  let community: LearningCommunity;
  const el = () => fixture.nativeElement as HTMLElement;
  const text = () => (el().textContent ?? '').replace(/\s+/g, ' ');
  const button = (label: string) =>
    [...el().querySelectorAll('button')].find(
      (item) => item.getAttribute('aria-label') === label || item.textContent?.trim() === label,
    ) as HTMLButtonElement;
  const type = (value: string) => {
    const field = el().querySelector('textarea') as HTMLTextAreaElement;
    field.value = value;
    field.dispatchEvent(new Event('input'));
  };
  const submit = () => el().querySelector('form')!.dispatchEvent(new Event('submit'));
  const show = async (inputs: Record<string, unknown> = {}) => {
    fixture = TestBed.createComponent(LearningCommunityPanelComponent);
    for (const [key, value] of Object.entries({ routeId: 7, ...inputs })) {
      fixture.componentRef.setInput(key, value);
    }
    await fixture.whenStable();
  };

  beforeEach(() => {
    community = {
      me: { alias: 'Tucán 361' },
      my_stars: null,
      rating: { average: 4.8, count: 36 },
      comments: [comment()],
      questions: [],
      next_cursor: null,
    };
    api = jasmine.createSpyObj<LearningCommunityService>('api', [
      'get',
      'rate',
      'comment',
      'removeComment',
      'ask',
    ]);
    api.get.and.callFake(() => of(community));
    confirm = jasmine.createSpy('confirm').and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [LearningCommunityPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LearningCommunityService, useValue: api },
        { provide: DialogService, useValue: { confirm } },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['success', 'error']) },
      ],
    });
  });

  it('muestra el promedio, los comentarios y con qué alias aparece', async () => {
    await show();
    expect(text()).toContain('4,8');
    expect(text()).toContain('36 calificaciones');
    expect(text()).toContain('Colibrí 7');
    expect(text()).toContain('Apareces como «Tucán 361». Nadie ve tu nombre ni tu tienda.');
  });

  it('lo que escriben otros se pinta como texto, nunca como HTML', async () => {
    community.comments = [comment({ body: '<img src=x onerror=alert(1)>' })];
    await show();
    expect(el().querySelector('img')).toBeNull();
    expect(text()).toContain('<img src=x onerror=alert(1)>');
  });

  it('califica y cambia el promedio y las estrellas de mis comentarios', async () => {
    community.comments = [comment({ mine: true, stars: null })];
    api.rate.and.returnValue(of({ average: 4.5, count: 37 }));
    await show();
    button('3 estrellas').click();
    await fixture.whenStable();
    expect(api.rate).toHaveBeenCalledOnceWith(7, 3);
    expect(text()).toContain('4,5');
    expect(button('3 estrellas').getAttribute('aria-pressed')).toBe('true');
    // Tocar la misma no manda nada.
    button('3 estrellas').click();
    expect(api.rate).toHaveBeenCalledTimes(1);
  });

  it('publica una sola vez aunque se toque dos veces, y limpia la caja', async () => {
    const reply = new Subject<LearningComment>();
    api.comment.and.returnValue(reply);
    await show();
    type('  Corta.  ');
    submit();
    submit();
    expect(api.comment).toHaveBeenCalledOnceWith(7, 'Corta.');
    // La respuesta llega después de pintar lo escrito, como en la red.
    await fixture.whenStable();
    expect(el().querySelector('textarea')!.value).toBe('  Corta.  ');
    reply.next(comment({ id: 'c2', body: 'Corta.', mine: true }));
    reply.complete();
    await fixture.whenStable();
    expect(text()).toContain('Corta.');
    expect(el().querySelector('textarea')!.value).toBe('');
  });

  it('la fecha sale en español y las estrellas de la calificación, llenas', async () => {
    await show();
    expect(el().querySelector('time')!.textContent).toMatch(/29 dic\.? 2026/);
    expect(el().querySelectorAll('svg.fill-current').length).toBe(10);
  });

  it('si no se puede publicar dice por qué y no pierde lo escrito', async () => {
    const message = 'Quita el enlace: aquí solo se puede escribir texto.';
    api.comment.and.returnValue(
      throwError(() => ({ error: { error_code: 'SYS_VALIDATION_001', message } })),
    );
    await show();
    type('Mira www.example.com');
    submit();
    await fixture.whenStable();
    expect(el().querySelector('[role=alert]')?.textContent).toContain(message);
    expect(el().querySelector('textarea')!.value).toBe('Mira www.example.com');
  });

  it('las frases del servidor llegan tal cual, sin cambiarse por la genérica', () => {
    for (const message of [
      'Ya habías publicado ese comentario.',
      'Ya enviaste esa pregunta. Te avisamos cuando esté respondida.',
      'Ya habías enviado esa pregunta.',
      'Escribe algo antes de enviar.',
      'Quita el nombre de tu tienda: los demás te ven solo con tu alias.',
      'Quita tu nombre: los demás te ven solo con tu alias.',
      'Esa diapositiva no es de esta ruta.',
    ])
      expect(
        parseApiError({ error: { error_code: 'SYS_VALIDATION_001', message } }).userMessage,
      ).toBe(message);
  });

  it('solo se puede borrar lo mío, y pide confirmación', async () => {
    community.comments = [comment(), comment({ id: 'c2', body: 'El mío', mine: true })];
    api.removeComment.and.returnValue(of(undefined));
    await show();
    expect(el().querySelectorAll('[aria-label="Borrar mi comentario"]').length).toBe(1);

    confirm.and.resolveTo(false);
    button('Borrar mi comentario').click();
    await fixture.whenStable();
    expect(api.removeComment).not.toHaveBeenCalled();

    confirm.and.resolveTo(true);
    button('Borrar mi comentario').click();
    await fixture.whenStable();
    await fixture.whenStable();
    expect(api.removeComment).toHaveBeenCalledOnceWith(7, 'c2');
    expect(text()).not.toContain('El mío');
  });

  it('trae más comentarios sin repetir', async () => {
    community.next_cursor = 'c1';
    await show();
    api.get.and.returnValue(
      of({ ...community, comments: [comment(), comment({ id: 'c9', body: 'Otro' })], next_cursor: null }),
    );
    button('Ver más comentarios').click();
    await fixture.whenStable();
    expect(api.get).toHaveBeenCalledWith(7, 'c1');
    expect(text().split('Muy clara.').length).toBe(2);
    expect(text()).toContain('Otro');
  });

  it('pregunta desde la diapositiva y avisa quién verá el nombre', async () => {
    api.ask.and.returnValue(of(question()));
    await show({ tab: 'ask', slideKey: 'k', slideTitle: 'Mesas' });
    expect(text()).toContain(
      'El equipo de Vendix verá tu nombre y tu tienda. Los demás solo verán tu alias',
    );
    type('¿Cómo muevo la mesa?');
    submit();
    await fixture.whenStable();
    expect(api.ask).toHaveBeenCalledOnceWith(7, '¿Cómo muevo la mesa?', 'k');
    expect(text()).toContain('Te avisamos cuando la respondamos');
    expect(text()).toContain('Por ahora solo la ves tú');
  });

  it('desde el aviso abre la pestaña con la pregunta resaltada', async () => {
    community.questions = [question({ answer: 'Toca «Mover».' })];
    await show({ focusQuestion: 'q1' });
    expect(el().querySelector('[data-question=q1]')?.classList).toContain('border-primary');
    expect(text()).toContain('Toca «Mover».');

    await show({ focusQuestion: 'otra' });
    expect(text()).toContain('Esa pregunta ya no está en la ruta.');
  });

  it('si el aviso llega con el panel abierto, trae la respuesta y conserva lo escrito', async () => {
    community.questions = [question()];
    await show({ tab: 'ask' });
    expect(text()).toContain('Esperando respuesta.');
    type('Otra duda');
    await fixture.whenStable();

    const reply = new Subject<LearningCommunity>();
    api.get.and.returnValue(reply);
    fixture.componentRef.setInput('focusQuestion', 'q1');
    await fixture.whenStable();
    reply.next({ ...community, questions: [question({ answer: 'Toca «Mover».' })] });
    reply.complete();
    await fixture.whenStable();
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(text()).toContain('Toca «Mover».');
    expect(text()).not.toContain('Esperando respuesta.');
    expect(el().querySelector('textarea')!.value).toBe('Otra duda');
  });

  it('mientras busca la pregunta del aviso no dice que ya no está', async () => {
    await show({ tab: 'ask' });
    const reply = new Subject<LearningCommunity>();
    api.get.and.returnValue(reply);
    fixture.componentRef.setInput('focusQuestion', 'q1');
    await fixture.whenStable();
    expect(text()).not.toContain('Esa pregunta ya no está en la ruta.');
    reply.next(community);
    reply.complete();
    await fixture.whenStable();
    expect(text()).toContain('Esa pregunta ya no está en la ruta.');
  });

  it('un fallo al cargar se puede reintentar', async () => {
    api.get.and.returnValue(
      throwError(() => ({ error: { message: 'Esta ruta de aprendizaje ya no está disponible.' } })),
    );
    await show();
    expect(text()).toContain('Esta ruta de aprendizaje ya no está disponible.');
    api.get.and.returnValue(of(community));
    button('Reintentar').click();
    await fixture.whenStable();
    expect(text()).toContain('Colibrí 7');
  });

  it('si se abre otra ruta, la respuesta de la anterior no se mezcla', async () => {
    const first = new Subject<LearningCommunity>();
    api.get.and.returnValues(first as Observable<LearningCommunity>, of(community));
    await show();
    fixture.componentRef.setInput('routeId', 8);
    await fixture.whenStable();
    first.next({ ...community, comments: [comment({ body: 'De la otra ruta' })] });
    await fixture.whenStable();
    expect(text()).not.toContain('De la otra ruta');
  });
});
