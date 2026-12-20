import { TestBed } from '@angular/core/testing';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { PrintGatewayClientService } from './print-gateway-client.service';
import { environment } from '../../../../environments/environment';

/**
 * QUI-1324 c3 — `POST /store/print-formats/resolve-for-document` solo pide el
 * estado del pago («Pre-cuenta») cuando «Imprimir ticket» lo necesita; la
 * impresión masiva y la auto-impresión mandan el mismo cuerpo de siempre.
 */
describe('PrintGatewayClientService · resolveDocument', () => {
  let service: PrintGatewayClientService;
  let httpMock: HttpTestingController;
  const url = `${environment.apiUrl}/store/print-formats/resolve-for-document`;
  const resolved = {
    format_type: 'pos_sale_ticket',
    document_id: 81,
    engine: 'html',
    reason: 'no_fiscal_activation',
    requires_invoice_emission: false,
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(PrintGatewayClientService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  it('sin opciones manda el cuerpo de siempre, sin include_payment_status', () => {
    service.resolveDocument('pos_order', 81, 'html').subscribe();

    const req = httpMock.expectOne(url);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ document_type: 'pos_order', document_id: 81, engine: 'html' });
    req.flush({ success: true, data: resolved });
  });

  it('con includePaymentStatus pide include_payment_status y devuelve payment_pending', () => {
    let paymentPending: boolean | undefined;
    service
      .resolveDocument('pos_order', 81, 'html', { includePaymentStatus: true })
      .subscribe((res) => (paymentPending = res.payment_pending));

    const req = httpMock.expectOne(url);
    expect(req.request.body).toEqual({
      document_type: 'pos_order',
      document_id: 81,
      engine: 'html',
      include_payment_status: true,
    });
    req.flush({ success: true, data: { ...resolved, payment_pending: true } });
    expect(paymentPending).toBeTrue();
  });
});
