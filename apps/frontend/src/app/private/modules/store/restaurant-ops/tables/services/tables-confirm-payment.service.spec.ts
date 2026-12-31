import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '../../../../../../../environments/environment';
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
    let applied: boolean | undefined;
    service.confirmPayment(7, 55).subscribe({ error: () => undefined });
    http.expectOne(url).flush({ message: 'Error' }, { status, statusText: 'Error' });
    service.confirmPayment(7, 55).subscribe((result) => (applied = result.payment_confirmation_applied));
    http.expectOne(url).flush(repeated);
    return applied;
  };

  it('tras un error del servidor, el reintento cuenta como confirmado aquí', () => {
    expect(retryAfter(500)).toBeTrue();
  });

  it('tras un rechazo, el pago lo confirmó otro equipo', () => {
    expect(retryAfter(409)).toBeFalse();
  });
});
