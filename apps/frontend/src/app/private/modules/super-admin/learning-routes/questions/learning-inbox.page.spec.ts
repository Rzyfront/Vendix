import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { of, throwError } from 'rxjs';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { LearningCommunityAdminService } from '../../../../../shared/learning-routes/community/learning-community-admin.service';
import {
  LearningCommunitySummary,
  LearningQuestionInboxItem,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { LearningInboxPage } from './learning-inbox.page';

registerLocaleData(localeEsCO, 'es-CO');

const item = (over: Partial<LearningQuestionInboxItem> = {}): LearningQuestionInboxItem => ({
  id: 'q1',
  route_id: 7,
  route_title: 'Meseros',
  route_published: true,
  slide_key: 'k',
  slide_title: 'Mesas',
  body: '¿Cómo muevo la mesa?',
  status: 'pending',
  answer: null,
  created_at: '2026-12-29T15:00:00.000Z',
  answered_at: null,
  alias: 'Tucán 361',
  industries: ['restaurant'],
  roles: ['waiter'],
  person_name: 'Persona de Prueba',
  store_name: 'Tienda de Prueba',
  ...over,
});

describe('LearningInboxPage (QUI-1503)', () => {
  let api: jasmine.SpyObj<LearningCommunityAdminService>;
  let confirm: jasmine.Spy;
  let fixture: ComponentFixture<unknown>;
  const summary = signal<LearningCommunitySummary | null>(null);
  const pending = (count: number): LearningCommunitySummary => ({
    pending: count,
    answered: 0,
    hidden: 0,
    routes: [{ id: 7, title: 'Meseros', pending: count }],
  });
  const el = () => fixture.nativeElement as HTMLElement;
  const text = () => (el().textContent ?? '').replace(/\s+/g, ' ');
  const button = (label: string) =>
    [...el().querySelectorAll('button')].find(
      (node) => node.textContent?.trim() === label,
    ) as HTMLButtonElement;
  const area = () => el().querySelector('textarea') as HTMLTextAreaElement;
  const type = (value: string) => {
    area().value = value;
    area().dispatchEvent(new Event('input'));
  };
  const open = async (url = '/inbox') => {
    const harness = await RouterTestingHarness.create(url);
    fixture = harness.fixture;
    await fixture.whenStable();
  };

  beforeEach(() => {
    summary.set(pending(1));
    api = jasmine.createSpyObj<LearningCommunityAdminService>(
      'api',
      ['loadSummary', 'questions', 'comments', 'answer', 'draft', 'setQuestionHidden', 'setCommentHidden'],
      { summary },
    );
    api.loadSummary.and.callFake(() => of(summary()!));
    api.questions.and.returnValue(of({ data: [item()], total: 1 }));
    api.comments.and.returnValue(of({ data: [], total: 0 }));
    confirm = jasmine.createSpy('confirm').and.resolveTo(true);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: 'inbox', component: LearningInboxPage }]),
        { provide: LearningCommunityAdminService, useValue: api },
        { provide: DialogService, useValue: { confirm } },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['success', 'error']) },
      ],
    });
  });

  it('muestra quién pregunta y desde dónde, y cuántas hay nuevas', async () => {
    await open();
    expect(api.questions).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ status: 'pending', page: 1 }),
    );
    for (const part of [
      '1 nueva',
      'Meseros · Mesas',
      '¿Cómo muevo la mesa?',
      'Tucán 361',
      'Restaurante · Mesero',
      'Persona de Prueba',
      'Tienda de Prueba',
    ])
      expect(text()).toContain(part);
  });

  it('responder la saca de «Nuevas»', async () => {
    api.answer.and.returnValue(of(item({ status: 'answered', answer: 'Toca «Mover».' })));
    await open();
    expect(button('Responder').disabled).toBeTrue();
    type(' Toca «Mover». ');
    await fixture.whenStable();
    summary.set(pending(0));
    button('Responder').click();
    await fixture.whenStable();
    expect(api.answer).toHaveBeenCalledOnceWith('q1', 'Toca «Mover».', false);
    expect(text()).toContain('No hay preguntas nuevas.');
  });

  it('«Sugerir con IA» llena la caja y no envía nada', async () => {
    api.draft.and.returnValue(of({ answer: 'Borrador' }));
    await open();
    type('Lo mío');
    await fixture.whenStable();
    confirm.and.resolveTo(false);
    button('Sugerir con IA').click();
    await fixture.whenStable();
    expect(api.draft).not.toHaveBeenCalled();
    expect(area().value).toBe('Lo mío');

    confirm.and.resolveTo(true);
    button('Sugerir con IA').click();
    await fixture.whenStable();
    await fixture.whenStable();
    expect(area().value).toBe('Borrador');
    expect(text()).toContain('Es un borrador de la IA: revísalo antes de enviarlo.');
    expect(api.answer).not.toHaveBeenCalled();
  });

  it('ocultar con una respuesta a medias pide confirmación', async () => {
    api.setQuestionHidden.and.returnValue(of(item({ status: 'hidden' })));
    await open();
    type('A medias');
    await fixture.whenStable();
    confirm.and.resolveTo(false);
    button('Ocultar').click();
    await fixture.whenStable();
    expect(api.setQuestionHidden).not.toHaveBeenCalled();
    expect(area().value).toBe('A medias');

    confirm.and.resolveTo(true);
    button('Ocultar').click();
    await fixture.whenStable();
    await fixture.whenStable();
    expect(api.setQuestionHidden).toHaveBeenCalledOnceWith('q1', true);
  });

  it('si otra persona ya respondió, lo dice y conserva el texto', async () => {
    const message = 'Otra persona del equipo ya respondió esta pregunta.';
    api.answer.and.returnValue(
      throwError(() => ({ error: { error_code: 'SYS_CONFLICT_001', message } })),
    );
    await open();
    type('Sí');
    await fixture.whenStable();
    button('Responder').click();
    await fixture.whenStable();
    expect(text()).toContain(message);
    expect(area().value).toBe('Sí');
  });

  it('avisa que llegaron nuevas sin mover la lista mientras se escribe', async () => {
    await open();
    type('Escribiendo');
    summary.set(pending(2));
    await fixture.whenStable();
    expect(text()).toContain('Llegaron preguntas nuevas.');
    expect(api.questions).toHaveBeenCalledTimes(1);
    button('Verlas').click();
    await fixture.whenStable();
    expect(api.questions).toHaveBeenCalledTimes(2);
    expect(area().value).toBe('Escribiendo');
    expect(text()).not.toContain('Llegaron preguntas nuevas.');
  });

  it('si falla «Actualizar», lo dice y conserva la lista y lo escrito', async () => {
    await open();
    type('Escribiendo');
    summary.set(pending(2));
    await fixture.whenStable();
    api.questions.and.returnValue(throwError(() => ({ status: 0 })));
    button('Verlas').click();
    await fixture.whenStable();
    expect(el().querySelector('app-alert-banner')).not.toBeNull();
    expect(area().value).toBe('Escribiendo');

    api.questions.and.returnValue(of({ data: [item()], total: 1 }));
    button('Actualizar').click();
    await fixture.whenStable();
    expect(el().querySelector('app-alert-banner')).toBeNull();
    expect(area().value).toBe('Escribiendo');
  });

  it('si falla otra pestaña, no deja la lista anterior', async () => {
    await open();
    api.questions.and.returnValue(throwError(() => ({ status: 0 })));
    const tab = [...el().querySelectorAll('app-sticky-header button')].find((node) =>
      node.textContent?.includes('Respondidas'),
    ) as HTMLButtonElement;
    tab.click();
    await fixture.whenStable();
    expect(text()).not.toContain('¿Cómo muevo la mesa?');
    expect(el().querySelector('app-empty-state')).not.toBeNull();
  });

  it('ir a otra pestaña y volver conserva la respuesta a medias', async () => {
    const tab = async (label: string) => {
      ([...el().querySelectorAll('app-sticky-header button')].find((node) =>
        node.textContent?.includes(label),
      ) as HTMLButtonElement).click();
      await fixture.whenStable();
    };
    await open();
    type('A medias');
    await fixture.whenStable();
    api.questions.and.returnValue(of({ data: [item({ id: 'q2', body: '¿Otra?' })], total: 1 }));
    await tab('Respondidas');
    expect(area().value).toBe('');
    api.questions.and.returnValue(of({ data: [item()], total: 1 }));
    await tab('Nuevas');
    expect(area().value).toBe('A medias');
    expect(button('Responder').disabled).toBeFalse();
  });

  it('avisa si la ruta de la pregunta no está publicada', async () => {
    await open();
    expect(text()).not.toContain('Esta ruta no está publicada');
    api.questions.and.returnValue(of({ data: [item({ route_published: false })], total: 1 }));
    button('Actualizar').click();
    await fixture.whenStable();
    expect(text()).toContain('Esta ruta no está publicada');
    expect(button('Responder')).toBeDefined();
  });

  it('tocar la pestaña abierta conserva la lista y lo escrito', async () => {
    await open();
    type('Escribiendo');
    await fixture.whenStable();
    const tab = [...el().querySelectorAll('app-sticky-header button')].find((node) =>
      node.textContent?.includes('Nuevas'),
    ) as HTMLButtonElement;
    tab.click();
    await fixture.whenStable();
    expect(text()).toContain('¿Cómo muevo la mesa?');
    expect(text()).not.toContain('No hay preguntas nuevas.');
    expect(area().value).toBe('Escribiendo');
  });

  it('el aviso abre solo esa pregunta, esté como esté', async () => {
    api.questions.and.returnValue(
      of({ data: [item({ status: 'answered', answer: 'Sí' })], total: 1 }),
    );
    await open('/inbox?pregunta=q1');
    expect(api.questions).toHaveBeenCalledOnceWith({ id: 'q1' });
    expect(text()).toContain('Ver todas las preguntas');
    expect(button('Corregir respuesta')).toBeDefined();
  });
});
