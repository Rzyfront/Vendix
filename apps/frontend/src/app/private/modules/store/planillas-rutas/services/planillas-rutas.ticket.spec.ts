import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { AiScanJobService } from '../../../../../core/services/ai-scan-job.service';
import { RepartosService } from '../../../store-delivery/services/repartos.service';
import { SaleTicketAutoPrintService } from '../../pos/services/sale-ticket-auto-print.service';
import { PlanillasRutasService } from './planillas-rutas.service';

describe('Ticket al cobrar en planillas y rutas', () => {
  let tickets: jasmine.SpyObj<SaleTicketAutoPrintService>;
  let http: HttpTestingController;

  beforeEach(() => {
    tickets = jasmine.createSpyObj<SaleTicketAutoPrintService>('SaleTicketAutoPrintService', ['afterCharge']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SaleTicketAutoPrintService, useValue: tickets },
        { provide: AuthFacade, useValue: {} },
        { provide: AiScanJobService, useValue: {} },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  const answer = (path: string, data: object) =>
    http.expectOne((req) => req.url.endsWith(path)).flush({ data });

  it('liquidar una parada con dinero pide el ticket, sin tiquete de despacho', () => {
    TestBed.inject(PlanillasRutasService).settleStop(7, 55, {} as never).subscribe();
    answer('/stops/55/settle', { id: 55, collected_order_id: 340 });
    expect(tickets.afterCharge).toHaveBeenCalledOnceWith(340, { dispatch: false });
  });

  it('el repartidor liquida con dinero y pide el ticket', () => {
    TestBed.inject(RepartosService).settleStop(55, {} as never).subscribe();
    answer('/stops/55/settle', { id: 55, collected_order_id: 340 });
    expect(tickets.afterCharge).toHaveBeenCalledOnceWith(340, { dispatch: false });
  });

  it('una parada sin cobro (rechazo, prepago, reintento) no pide ticket', () => {
    TestBed.inject(PlanillasRutasService).settleStop(7, 55, {} as never).subscribe();
    answer('/stops/55/settle', { id: 55 });
    TestBed.inject(RepartosService).settleStop(56, {} as never).subscribe();
    answer('/stops/56/settle', { id: 56 });
    expect(tickets.afterCharge).not.toHaveBeenCalled();
  });

  it('el cierre rápido pide un ticket por orden cobrada, esperando el pago', () => {
    TestBed.inject(PlanillasRutasService).quickClose(7, {} as never).subscribe();
    answer('/7/quick-close', { already_closed: false, collected_order_ids: [340, 341] });
    expect(tickets.afterCharge.calls.allArgs()).toEqual([
      [340, { dispatch: false, awaitPayment: true }],
      [341, { dispatch: false, awaitPayment: true }],
    ]);
  });

  it('una ruta ya cerrada no pide ticket', () => {
    TestBed.inject(PlanillasRutasService).quickClose(7, {} as never).subscribe();
    answer('/7/quick-close', { already_closed: true });
    expect(tickets.afterCharge).not.toHaveBeenCalled();
  });

  it('confirmar la hoja escaneada pide el ticket de lo cobrado', () => {
    TestBed.inject(PlanillasRutasService)
      .confirmScan(7, new File([''], 'hoja.pdf'), { stops: [] })
      .subscribe();
    answer('/7/scan/confirm', { collected_order_ids: [340] });
    expect(tickets.afterCharge).toHaveBeenCalledOnceWith(340, { dispatch: false });
  });
});
