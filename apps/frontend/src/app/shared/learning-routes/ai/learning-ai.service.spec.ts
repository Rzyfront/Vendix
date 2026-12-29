import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LearningAiService, LearningProposalError } from './learning-ai.service';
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

  it('un fallo trae la frase para la persona', () => {
    const seen = start();
    answer({ status: 'failed', proposal: null, error: 'Vuelve a enviarlo.' });
    expect(seen[0]).toBeInstanceOf(LearningProposalError);
    expect((seen[0] as Error).message).toBe('Vuelve a enviarlo.');
  });
});
