import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LearningAiService, LearningProposalError, LearningProposalPending } from './learning-ai.service';
import { draftOf, proposalOf, slideOf } from './learning-ai.testing';

describe('LearningAiService (QUI-1503)', () => {
  let http: HttpTestingController;
  const request = { instruction: 'Hola', slide_key: null, draft: draftOf([slideOf('a')]), history: [] };

  beforeEach(() => {
    jasmine.clock().install();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    http.verify();
    jasmine.clock().uninstall();
  });
  const start = () => {
    const seen: unknown[] = [];
    TestBed.inject(LearningAiService)
      .propose(7, request)
      .subscribe({ next: (value) => seen.push(value), error: (error) => seen.push(error) });
    http.expectOne((r) => r.url.endsWith('/superadmin/learning-routes/7/ai/propose')).flush({ data: { job_id: '5' } });
    return seen;
  };
  const answer = (data: unknown) => http.expectOne((r) => r.url.endsWith('/7/ai/propose/5')).flush({ data });

  it('espera la propuesta sin dejar colgada la petición', () => {
    const seen = start();
    answer({ status: 'pending', proposal: null, error: null });
    expect(seen).toEqual([]);
    jasmine.clock().tick(1_600);
    const proposal = proposalOf(request.draft, []);
    answer({ status: 'ready', proposal, error: null });
    expect(seen).toEqual([proposal]);
  });

  const cut = () =>
    http
      .expectOne((r) => r.url.endsWith('/7/ai/propose/5'))
      .flush(null, { status: 502, statusText: 'Bad Gateway' });

  it('un corte breve se reintenta sin perder el pedido', () => {
    const seen = start();
    cut();
    jasmine.clock().tick(1_100);
    const proposal = proposalOf(request.draft, []);
    answer({ status: 'ready', proposal, error: null });
    expect(seen).toEqual([proposal]);
  });

  it('si el corte sigue, dice qué pedido quedó en el servidor', () => {
    const seen = start();
    for (const wait of [1_100, 2_100, 4_100]) {
      cut();
      jasmine.clock().tick(wait);
    }
    cut();
    expect(seen[0]).toBeInstanceOf(LearningProposalPending);
    expect((seen[0] as LearningProposalPending).jobId).toBe('5');
  });

  it('un fallo trae la frase para la persona', () => {
    const seen = start();
    answer({ status: 'failed', proposal: null, error: 'Vuelve a enviarlo.' });
    expect(seen[0]).toBeInstanceOf(LearningProposalError);
    expect((seen[0] as Error).message).toBe('Vuelve a enviarlo.');
  });
});
