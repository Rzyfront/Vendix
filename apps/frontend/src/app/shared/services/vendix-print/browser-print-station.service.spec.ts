import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { DocumentPrintService } from '../print/document-print.service';
import { BrowserPrintStationService } from './browser-print-station.service';
import { printDeviceKey } from './print-device';
import { VendixPrintApiService } from './vendix-print-api.service';
import { VendixPrintLiveService } from './vendix-print-live.service';

/** Como dueño sin la app, quiero que un computador con Vendix abierto imprima, una sola vez. */
describe('BrowserPrintStationService', () => {
  const JOB = { id: 3, claim_id: 'c1', copies: 2, html: '<html><body>1</body></html>' };
  const summary = signal<{ this_agent: { id: number; name: string } | null } | null>(null);
  const changes = signal(0);
  let api: jasmine.SpyObj<VendixPrintApiService>;
  let printGatewayHtml: jasmine.Spy;

  const settle = async () => {
    for (let i = 0; i < 8; i++) {
      TestBed.tick();
      await new Promise((resolve) => setTimeout(resolve));
    }
  };
  const outcome = () => api.finishInBrowser.calls.allArgs().map(([job, , o]) => [job.id, o.result]);

  // El servicio lo baja al imprimir: con el archivo ya cargado, `settle` alcanza siempre.
  beforeAll(() => import('../print/document-print.service'));
  beforeEach(() => {
    printDeviceKey();
    summary.set(null);
    api = jasmine.createSpyObj<VendixPrintApiService>('api', [
      'claimInBrowser',
      'startInBrowser',
      'finishInBrowser',
    ]);
    api.claimInBrowser.and.returnValues(
      of({ is_agent: true, jobs: [JOB] }),
      of({ is_agent: true, jobs: [] }),
    );
    api.startInBrowser.and.returnValue(of({ can_print: true }));
    api.finishInBrowser.and.returnValue(of({}));
    printGatewayHtml = jasmine.createSpy('printGatewayHtml').and.resolveTo();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: VendixPrintApiService, useValue: api },
        { provide: VendixPrintLiveService, useValue: { summary, changes } },
        { provide: DocumentPrintService, useValue: { printGatewayHtml } },
      ],
    });
    TestBed.inject(BrowserPrintStationService);
  });
  afterEach(async () => {
    summary.set(null);
    await settle();
  });

  it('el celular del mesero, que no es un equipo, nunca pregunta ni imprime', async () => {
    summary.set({ this_agent: null });
    await settle();
    expect(api.claimInBrowser).not.toHaveBeenCalled();
  });

  it('saca la hoja con sus copias, avisa antes de empezar y confirma', async () => {
    summary.set({ this_agent: { id: 1, name: 'Caja' } });
    await settle();
    expect(printGatewayHtml).toHaveBeenCalledOnceWith(JOB.html, 2, { sandbox: true });
    expect(api.startInBrowser).toHaveBeenCalledBefore(printGatewayHtml);
    expect(outcome()).toEqual([[3, 'printed']]);
    expect(api.claimInBrowser).toHaveBeenCalledTimes(2);
  });

  it('si la hoja ya pasó a otro equipo, no la imprime', async () => {
    api.startInBrowser.and.returnValue(of({ can_print: false }));
    summary.set({ this_agent: { id: 1, name: 'Caja' } });
    await settle();
    expect(printGatewayHtml).not.toHaveBeenCalled();
    expect(api.finishInBrowser).not.toHaveBeenCalled();
  });

  it('falla segura antes de empezar; después, «por verificar»', async () => {
    api.startInBrowser.and.returnValue(throwError(() => new Error('sin internet')));
    summary.set({ this_agent: { id: 1, name: 'Caja' } });
    await settle();
    expect(outcome()).toEqual([[3, 'failed']]);

    api.finishInBrowser.calls.reset();
    api.claimInBrowser.and.returnValues(of({ is_agent: true, jobs: [JOB] }), of({ is_agent: true, jobs: [] }));
    api.startInBrowser.and.returnValue(of({ can_print: true }));
    printGatewayHtml.and.rejectWith(new Error('x'));
    changes.update((n) => n + 1);
    await settle();
    expect(outcome()).toEqual([[3, 'unknown']]);
  });
});
