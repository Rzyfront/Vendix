import { provideZonelessChangeDetection, type Type } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom, type Observable } from 'rxjs';

import { AiScanJobService } from '../../../../../core/services/ai-scan-job.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { CarteraService } from '../../accounting/services/cartera.service';
import { ConsultationsService } from '../../consultations/services/consultations.service';
import { LodgingReservationsService } from '../../hospitality/reservations/services/lodging-reservations.service';
import { PaymentRequestsService } from '../../payment-requests/services/payment-requests.service';
import { PlanillasRutasService } from '../../planillas-rutas/services/planillas-rutas.service';
import { ServiceStationsService } from '../../reservations/components/service-stations/service-stations.service';
import { ReservationsService } from '../../reservations/services/reservations.service';
import { SplitAccountTicketService } from '../../restaurant-ops/tables/services/split-account-ticket.service';
import { type LostCharge, SaleTicketAutoPrintService } from './sale-ticket-auto-print.service';

/**
 * Se cobró, pero la pantalla recibió un error: cada servicio dice dónde buscar la orden
 * para que su ticket salga igual. La espera y la impresión se prueban en
 * `sale-ticket-auto-print.service.spec.ts`.
 */
describe('Ticket cuando se pierde la respuesta del cobro', () => {
  let recoverCharge: jasmine.Spy;
  let recoverAccount: jasmine.Spy;
  let http: HttpTestingController;
  const now = () => new Date().toISOString();
  const before = '2020-01-01T00:00:00.000Z';

  beforeEach(() => {
    recoverCharge = jasmine.createSpy('recoverCharge').and.resolveTo();
    recoverAccount = jasmine.createSpy('recoverAccount').and.resolveTo();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SaleTicketAutoPrintService, useValue: { recoverCharge } },
        { provide: SplitAccountTicketService, useValue: { recoverCharge: recoverAccount } },
        { provide: AuthFacade, useValue: {} },
        { provide: AiScanJobService, useValue: {} },
        { provide: CurrencyFormatService, useValue: {} },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  /** Lanza el cobro y le responde 504. */
  const lose = <S>(token: Type<S>, call: (service: S) => Observable<unknown>, path: string) => {
    call(TestBed.inject(token)).subscribe({ error: () => undefined });
    http
      .expectOne((req) => req.method !== 'GET' && req.url.endsWith(path))
      .flush({ message: 'x' }, { status: 504, statusText: 'Gateway Timeout' });
  };

  /** Lo que se encuentra al releer; `reads` son las respuestas del servidor, en orden. */
  const find = async (...reads: Array<[path: string, data: object]>): Promise<LostCharge | null> => {
    const source = recoverCharge.calls.mostRecent().args[1] as () => Observable<LostCharge | null>;
    const found = firstValueFrom(source());
    for (const [path, data] of reads) http.expectOne((req) => req.url.endsWith(path)).flush({ data });
    return found;
  };
  const options = () => recoverCharge.calls.mostRecent().args[2];

  it('abono en la cartera: la venta de esa cuenta; una que no es de venta, no', async () => {
    lose(CarteraService, (s) => s.registerArPayment(4, {} as never), '/4/payment');
    expect(options()).toEqual({ invoice: false, since: jasmine.any(Number) });
    // La orden no guarda el abono entre sus pagos: la cuenta dice cuándo entró el último.
    const account = { source_id: 42, last_payment_date: before };
    expect(await find(['/4', { ...account, source_type: 'credit_sale' }])).toEqual({ orderIds: [42], doneAt: before });
    expect(await find(['/4', { ...account, source_type: 'manual' }])).toEqual({ orderIds: [null], doneAt: before });
  });

  it('cobro para reservar: la orden de la reserva, solo si la solicitud quedó pagada', async () => {
    TestBed.inject(PaymentRequestsService).recoverTicket(3, { status: 504 }, 123);
    expect(options()).toEqual({ awaitPayment: true, since: 123 });
    expect(
      await find(['/3', { status: 'paid', purpose: 'service_rental:77' }], ['/77', { order_id: 61, status: 'confirmed' }]),
    ).toEqual({ orderIds: [61], invoice: false });
    expect(await find(['/3', { status: 'awaiting_confirmation', purpose: 'service_rental:77' }])).toBeNull();
  });

  it('cobrar una reserva: su orden; antes de la visita no espera factura', async () => {
    lose(ReservationsService, (s) => s.registerPrepayPayment(77, {} as never), '/77/prepay-payment');
    expect(options()).toEqual({ since: jasmine.any(Number) });
    expect(await find(['/77', { order_id: 61, status: 'pending' }])).toEqual({ orderIds: [61], invoice: false });
    expect(await find(['/77', { order_id: 61, status: 'completed' }])).toEqual({ orderIds: [61] });
    expect(await find(['/77', { order_id: null, status: 'pending' }])).toBeNull();
  });

  it('completar una reserva o una consulta: solo si quedó completada, y por el anticipo de caja', async () => {
    // `GET store/consultations/:id` trae la reserva dentro de `booking`.
    const finish: Array<[() => void, (booking: object) => object]> = [
      [() => lose(ReservationsService, (s) => s.completeReservation(77), '/77/complete'), (booking) => booking],
      [() => lose(ConsultationsService, (s) => s.complete(77), '/77/complete'), (booking) => ({ booking, submission: null })],
    ];
    for (const [run, answer] of finish) {
      run();
      expect(options()).toEqual({ deskDeposit: true, since: jasmine.any(Number) });
      expect(await find(['/77', answer({ order_id: 61, status: 'completed', updated_at: before })])).toEqual({ orderIds: [61], doneAt: before });
      expect(await find(['/77', answer({ order_id: 61, status: 'confirmed' })])).toBeNull();
    }
  });

  it('liquidar una atención con anticipo: dice cuándo se liquidó, para no repetir ni callar', async () => {
    lose(ServiceStationsService, (s) => s.settleDeposit(9, {} as never), '/9/settle');
    expect(options()).toEqual({ deskDeposit: true, since: jasmine.any(Number) });
    expect(await find(['/9', { order_id: 61, deposit: { settled_at: before } }])).toEqual({ orderIds: [61], doneAt: before });
    expect(await find(['/9', { order_id: 61, deposit: { settled_at: null } }])).toBeNull();
    expect(await find(['/9', { order_id: 61, deposit: null }])).toBeNull();
  });

  it('planilla: las paradas con dinero liquidadas en este intento', async () => {
    const stop = (id: number, order: number, extra: object = {}) => ({
      id,
      collected_amount: '100',
      settled_at: now(),
      dispatch_note: { order: { id: order } },
      ...extra,
    });
    const route = {
      stops: [stop(55, 340), stop(56, 341), stop(57, 342, { collected_amount: '0' }), stop(58, 343, { settled_at: before })],
    };
    lose(PlanillasRutasService, (s) => s.settleStop(7, 55, {} as never), '/stops/55/settle');
    expect(options()).toEqual({ dispatch: false, route: 'settle' });
    expect(await find(['/7', route])).toEqual({ orderIds: [340] });

    lose(PlanillasRutasService, (s) => s.quickClose(7, {} as never), '/7/quick-close');
    expect(options()).toEqual({ dispatch: false, route: 'close' });
    expect(await find(['/7', route])).toEqual({ orderIds: [340, 341] });

    lose(
      PlanillasRutasService,
      (s) => s.confirmScan(7, new File([''], 'hoja.pdf'), { stops: [{ stop_id: 56 }] } as never),
      '/7/scan/confirm',
    );
    expect(await find(['/7', route])).toEqual({ orderIds: [341] });
  });

  it('salida del hotel: el folio cerrado que cobró el personal', async () => {
    const folio = (extra: object) => ({ status: 'closed', closed_at: before, order_id: 61, balance: 0, payments: [{ collected_online: false }], ...extra });
    lose(LodgingReservationsService, (s) => s.checkOut(9, { request_id: 'r' }), '/9/check-out');
    expect(await find(['/9/folio', folio({})])).toEqual({ orderIds: [61], doneAt: before });
    expect(options()).toEqual({ since: jasmine.any(Number) });
    expect(await find(['/9/folio', folio({ payments: [{ collected_online: true }] })])).toEqual({ orderIds: [null], doneAt: before });
    expect(await find(['/9/folio', folio({ status: 'open' })])).toBeNull();
  });

  it('cuenta del folio dividido: se relee esa cuenta', () => {
    lose(
      LodgingReservationsService,
      (s) => s.payFolioSplitAccount(9, 2, { store_payment_method_id: 4, amount: 10, request_id: 'r' }),
      '/pay',
    );
    expect(recoverAccount.calls.mostRecent().args[1]).toBe(2);
    expect(recoverCharge).not.toHaveBeenCalled();
  });
});
