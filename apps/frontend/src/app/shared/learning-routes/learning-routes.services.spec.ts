import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LearningRoutesAdminService } from './learning-routes-admin.service';
import { LearningRoutesService } from './learning-routes.service';

describe('Servicios de rutas de aprendizaje (QUI-1503)', () => {
  let http: HttpTestingController;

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

  it('guarda el avance sin mandar persona ni tienda', () => {
    TestBed.inject(LearningRoutesService)
      .saveProgress(7, { slide_key: 'k', seconds: 12 })
      .subscribe();
    const request = http.expectOne((r) => r.url.endsWith('/store/help/learning-routes/7/progress'));
    expect(request.request.method).toBe('PUT');
    expect(request.request.body).toEqual({ slide_key: 'k', seconds: 12 });
    request.flush({ data: {} });
  });

  it('manda las respuestas del examen con la versión que se está viendo', () => {
    const exam = { version: 2, answers: [{ question_id: 'a', option: 1 }] };
    TestBed.inject(LearningRoutesService).answerExam(7, exam).subscribe();
    const request = http.expectOne((r) => r.url.endsWith('/store/help/learning-routes/7/exam'));
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual(exam);
    request.flush({ data: { answers: [], result: null } });
  });

  it('lista en Súper Admin solo con los filtros puestos', () => {
    let total = 0;
    TestBed.inject(LearningRoutesAdminService)
      .list({ status: 'draft', search: '', role: 'waiter' })
      .subscribe((page) => (total = page.total));
    const request = http.expectOne((r) => r.url.endsWith('/superadmin/learning-routes'));
    expect(request.request.params.toString()).toBe('status=draft&role=waiter');
    request.flush({ data: [], meta: { total: 3 } });
    expect(total).toBe(3);
  });

  it('publica con la revisión que se está viendo', () => {
    TestBed.inject(LearningRoutesAdminService).publish(7, 4).subscribe();
    const request = http.expectOne((r) => r.url.endsWith('/superadmin/learning-routes/7/publish'));
    expect(request.request.body).toEqual({ revision: 4 });
    request.flush({ data: {} });
  });
});
