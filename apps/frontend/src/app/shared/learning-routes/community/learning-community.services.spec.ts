import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LearningCommunityAdminService } from './learning-community-admin.service';
import { LearningCommunityService } from './learning-community.service';

describe('Servicios de la comunidad de las rutas (QUI-1503)', () => {
  let http: HttpTestingController;
  const store = (path: string) =>
    http.expectOne((r) => r.url.endsWith(`/store/help/learning-routes/${path}`));
  const admin = (path: string) =>
    http.expectOne((r) => r.url.endsWith(`/superadmin/learning-routes/${path}`));

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('calificar, comentar y preguntar solo mandan lo que la persona escribió', () => {
    const service = TestBed.inject(LearningCommunityService);
    service.rate(7, 4).subscribe();
    service.comment(7, 'Hola').subscribe();
    service.ask(7, '¿Cómo?', 'k').subscribe();
    const sent = [store('7/rating'), store('7/comments'), store('7/questions')];
    expect(sent.map((r) => r.request.body)).toEqual([
      { stars: 4 },
      { body: 'Hola' },
      { body: '¿Cómo?', slide_key: 'k' },
    ]);
    sent.forEach((r) => r.flush({ data: {} }));

    service.ask(7, '¿Cómo?', null).subscribe();
    const plain = store('7/questions');
    expect(plain.request.body).toEqual({ body: '¿Cómo?' });
    plain.flush({ data: {} });
  });

  it('pide más comentarios con el cursor', () => {
    TestBed.inject(LearningCommunityService).get(7, 'c1').subscribe();
    const request = store('7/community');
    expect(request.request.params.toString()).toBe('cursor=c1');
    request.flush({ data: {} });
  });

  it('la bandeja comparte el contador y manda solo los filtros puestos', () => {
    const service = TestBed.inject(LearningCommunityAdminService);
    service.loadSummary().subscribe();
    admin('questions/summary').flush({ data: { pending: 3, answered: 0, hidden: 0, routes: [] } });
    expect(service.summary()?.pending).toBe(3);

    let total = 0;
    service
      .questions({ status: 'pending', route_id: undefined, page: 1 })
      .subscribe((page) => (total = page.total));
    const list = admin('questions');
    expect(list.request.params.toString()).toBe('status=pending&page=1');
    list.flush({ data: [], meta: { total: 9 } });
    expect(total).toBe(9);
  });

  it('corregir una respuesta lo dice; responder no', () => {
    const service = TestBed.inject(LearningCommunityAdminService);
    service.answer('q', 'Sí', false).subscribe();
    const first = admin('questions/q/answer');
    expect(first.request.body).toEqual({ answer: 'Sí' });
    first.flush({ data: {} });
    service.answer('q', 'No', true).subscribe();
    const second = admin('questions/q/answer');
    expect(second.request.body).toEqual({ answer: 'No', edit: true });
    second.flush({ data: {} });
  });
});
