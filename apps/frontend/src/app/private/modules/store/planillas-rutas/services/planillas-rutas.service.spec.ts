import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Observable } from 'rxjs';

import { PlanillasRutasService } from './planillas-rutas.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { AiScanJobService } from '../../../../../core/services/ai-scan-job.service';
import { DispatchTicketPrintService } from '../../dispatch-ticket/services/dispatch-ticket-print.service';

describe('PlanillasRutasService: el tiquete no depende de la pantalla', () => {
  const calls: Array<[string, (service: PlanillasRutasService) => Observable<unknown>]> = [
    ['crear planilla', (service) => service.create({ stops: [] } as never)],
    ['agregar paradas', (service) => service.addStops(3, { stops: [] })],
    ['despachar planilla', (service) => service.dispatch(3)],
  ];

  for (const [label, call] of calls) {
    it(`${label}: salir antes de la respuesta imprime igual y no avisa a la pantalla`, () => {
      const printConfirmed = jasmine.createSpy('printConfirmed').and.resolveTo(undefined);
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          provideHttpClient(),
          provideHttpClientTesting(),
          { provide: AuthFacade, useValue: {} },
          { provide: AiScanJobService, useValue: {} },
          { provide: DispatchTicketPrintService, useValue: { printConfirmed } },
        ],
      });
      const http = TestBed.inject(HttpTestingController);
      const screen = jasmine.createSpy('screen');

      call(TestBed.inject(PlanillasRutasService)).subscribe(screen).unsubscribe();
      const request = http.expectOne(() => true);
      expect(request.cancelled).toBeFalse();
      const confirmed_dispatch_notes = [{ id: 55, order_id: 12 }];
      request.flush({ success: true, data: { confirmed_dispatch_notes } });

      expect(printConfirmed).toHaveBeenCalledOnceWith(confirmed_dispatch_notes);
      expect(screen).not.toHaveBeenCalled();
      http.verify();
    });
  }
});
