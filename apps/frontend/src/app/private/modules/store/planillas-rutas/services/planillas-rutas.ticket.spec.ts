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
    tickets = jasmine.createSpyObj<SaleTicketAutoPrintService>('SaleTicketAutoPrintService', ['afterCharge', 'recoverCharge']);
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
    expect(tickets.afterCharge).toHaveBeenCalledOnceWith(340, { dispatch: false, route: 'settle' });
  });

  it('la app del repartidor no pide el ticket: su sesión no puede leer la orden', () => {
    TestBed.inject(RepartosService).settleStop(55, {} as never).subscribe();
    answer('/stops/55/settle', { id: 55, collected_order_id: 340 });
    expect(tickets.afterCharge).not.toHaveBeenCalled();
  });

  it('una parada sin cobro (rechazo, prepago, reintento) no pide ticket', () => {
    TestBed.inject(PlanillasRutasService).settleStop(7, 55, {} as never).subscribe();
    answer('/stops/55/settle', { id: 55 });
    expect(tickets.afterCharge).not.toHaveBeenCalled();
  });

  it('el cierre rápido pide un ticket por orden cobrada, esperando el pago y la entrega', () => {
    TestBed.inject(PlanillasRutasService).quickClose(7, {} as never).subscribe();
    answer('/7/quick-close', { already_closed: false, collected_order_ids: [340, 341] });
    expect(tickets.afterCharge.calls.allArgs()).toEqual([
      [340, { dispatch: false, route: 'close' }],
      [341, { dispatch: false, route: 'close' }],
    ]);
  });

  it('una ruta ya cerrada no pide ticket', () => {
    TestBed.inject(PlanillasRutasService).quickClose(7, {} as never).subscribe();
    answer('/7/quick-close', { already_closed: true });
    expect(tickets.afterCharge).not.toHaveBeenCalled();
  });

  it('salir antes de la respuesta no pierde el ticket', () => {
    const service = TestBed.inject(PlanillasRutasService);
    service.settleStop(7, 55, {} as never).subscribe().unsubscribe();
    answer('/stops/55/settle', { id: 55, collected_order_id: 340 });
    service.quickClose(7, {} as never).subscribe().unsubscribe();
    answer('/7/quick-close', { already_closed: false, collected_order_ids: [341] });
    service.confirmScan(7, new File([''], 'hoja.pdf'), { stops: [] }).subscribe().unsubscribe();
    answer('/7/scan/confirm', { collected_order_ids: [342] });
    expect(tickets.afterCharge.calls.allArgs().map(([id]) => id)).toEqual([340, 341, 342]);
  });

  it('confirmar la hoja escaneada pide el ticket de lo cobrado', () => {
    TestBed.inject(PlanillasRutasService)
      .confirmScan(7, new File([''], 'hoja.pdf'), { stops: [] })
      .subscribe();
    answer('/7/scan/confirm', { collected_order_ids: [340] });
    expect(tickets.afterCharge).toHaveBeenCalledOnceWith(340, { dispatch: false, route: 'settle' });
  });
});
