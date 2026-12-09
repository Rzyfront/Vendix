import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '../../../../../../environments/environment';
import { PaymentAiService } from './payment-ai.service';

describe('PaymentAiService (QUI-1197 F4)', () => {
  let service: PaymentAiService;
  let http: HttpTestingController;
  const base = `${environment.apiUrl}/store/payment-center`;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(PaymentAiService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('getPaymentAi reads GET payments/:ref/ai with the ref encoded', () => {
    let result: unknown;
    service.getPaymentAi('order_payment:10').subscribe((r) => (result = r));
    const req = http.expectOne(`${base}/payments/order_payment%3A10/ai`);
    expect(req.request.method).toBe('GET');
    req.flush({ data: { enabled: true, status: 'read' } });
    expect(result).toEqual({ enabled: true, status: 'read' } as never);
  });

  it('reanalyzePayment POSTs {confirm: true}', () => {
    let result: unknown;
    service.reanalyzePayment('order_payment:10').subscribe((r) => (result = r));
    const req = http.expectOne(`${base}/payments/order_payment%3A10/ai/reanalyze`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ confirm: true });
    req.flush({ data: { status: 'pending' } });
    expect(result).toEqual({ status: 'pending' });
  });

  it('getAssistantAiUsage reads GET assistant/ai-usage', () => {
    let result: unknown;
    service.getAssistantAiUsage().subscribe((r) => (result = r));
    const req = http.expectOne(`${base}/assistant/ai-usage`);
    expect(req.request.method).toBe('GET');
    req.flush({ data: { enabled: true } });
    expect(result).toEqual({ enabled: true } as never);
  });
});
