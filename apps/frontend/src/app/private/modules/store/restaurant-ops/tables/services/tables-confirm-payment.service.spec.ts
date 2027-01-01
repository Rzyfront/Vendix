import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '../../../../../../../environments/environment';
import type { ConfirmTablePaymentResult, PayTableSessionDto } from '../interfaces/table.interface';
import { TablesService } from './tables.service';

/** El ticket sale una vez: de quien confirmó el pago, también si se perdió la respuesta. */
describe('TablesService.confirmPayment — reintento', () => {
  const url = `${environment.apiUrl}/store/table-sessions/7/payments/55/confirm`;
  const repeated = { data: { state: 'succeeded', payment_id: 55, payment_confirmation_applied: false } };
  let service: TablesService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(TablesService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  /** Falla con ese estado, reintenta y otro ya figura como confirmado. */
  const retryAfter = (status: number) => {
    let retried: ConfirmTablePaymentResult | undefined;
    service.confirmPayment(7, 55).subscribe({ error: () => undefined });
    http.expectOne(url).flush({ message: 'Error' }, { status, statusText: 'Error' });
    service.confirmPayment(7, 55).subscribe((result) => (retried = result));
    http.expectOne(url).flush(repeated);
    return retried;
  };

  it('tras un error del servidor, el reintento dice cuándo se pidió la primera vez', () => {
    const before = Date.now();
    const result = retryAfter(500);
    expect(result?.payment_confirmation_applied).toBeFalse();
    expect(result?.lost_since).toBeGreaterThanOrEqual(before);
  });

  it('tras un rechazo, el pago lo confirmó otro equipo', () => {
    expect(retryAfter(409)?.lost_since).toBeUndefined();
  });

  const applied = { message: 'Error', details: { payment_applied: true } };
  for (const [name, status, body, told] of [
    ['un error del servidor', 502, { message: 'Error' }, 1],
    ['un rechazo que alcanzó a cobrar', 409, applied, 1],
    ['un rechazo', 409, { message: 'Error' }, 0],
  ] as const) {
    it(`${name} ${told ? 'avisa' : 'no avisa'} que el cobro pudo quedar hecho, aunque la pantalla reciba un texto`, () => {
      const lost = jasmine.createSpy('onMayHaveCharged');
      const failed = jasmine.createSpy('error');
      service.confirmPayment(7, 55, {}, lost).subscribe({ error: failed });
      http.expectOne(url).flush(body, { status, statusText: 'Error' });
      expect(lost).toHaveBeenCalledTimes(told);

      service.payTableSession({ table_session_id: 7 } as PayTableSessionDto, lost).subscribe({ error: failed });
      http.expectOne(`${environment.apiUrl}/store/payments/pos`).flush(body, { status, statusText: 'Error' });
      expect(lost).toHaveBeenCalledTimes(told * 2);
      expect(failed.calls.allArgs().every(([error]) => typeof error === 'string')).toBeTrue();
    });
  }
});
