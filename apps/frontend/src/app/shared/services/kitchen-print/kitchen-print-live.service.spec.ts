import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { ToastService } from '../../components/toast/toast.service';
import { DocumentPrintService } from '../print/document-print.service';
import { VendixPrintLiveService } from '../vendix-print/vendix-print-live.service';
import { KitchenPrintLiveService } from './kitchen-print-live.service';

/** QUI-1484 — quién imprime las comandas, qué no salió y qué se le dice a quien pidió. */
describe('KitchenPrintLiveService', () => {
  let http: HttpTestingController;
  let printGatewayBatch: jasmine.Spy;
  let service: KitchenPrintLiveService;
  const release = jasmine.createSpy('release');
  const refresh = jasmine.createSpy('refresh').and.resolveTo();

  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      TestBed.tick();
      await new Promise((resolve) => setTimeout(resolve));
    }
  };
  const status = (is_this: boolean) => ({
    data: {
      enabled: true, prints: true, printer_ready: false, issues: [],
      device: { name: 'Caja', is_this, is_online: true },
    },
  });
  const answerStatus = async (is_this: boolean) => {
    http.expectOne((r) => r.url.endsWith('/store/kitchen-print/status')).flush(status(is_this));
    await settle();
  };

  beforeEach(() => {
    refresh.calls.reset();
    printGatewayBatch = jasmine
      .createSpy('printGatewayBatch')
      .and.resolveTo({ printedIds: ['90'], failedIds: [] });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: VendixPrintLiveService,
          useValue: { changes: signal(0), issuesOpen: signal(false), watch: () => release, refresh },
        },
        { provide: DocumentPrintService, useValue: { printGatewayBatch } },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['show', 'success']) },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    service = TestBed.inject(KitchenPrintLiveService);
  });

  afterEach(() => {
    service.stop();
    http.verify();
  });

  it('sin iniciar no consulta nada', async () => {
    await settle();
    http.expectNone(() => true);
  });

  it('marcar este equipo lo dice de una vez a lo que imprime', async () => {
    const marked = service.setThisDevice(true, 'Caja');
    const request = http.expectOne((r) => r.url.endsWith('/store/kitchen-print/device'));
    expect(request.request.body).toEqual({ device_key: jasmine.any(String), name: 'Caja' });
    request.flush(status(true));
    expect((await marked).device?.is_this).toBeTrue();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('a quien pidió le responde por la comanda de su envío', async () => {
    service.start();
    await settle();
    await answerStatus(false);
    jasmine.clock().install();
    try {
      void service.follow(5, [10, 11]);
      jasmine.clock().tick(3_000);
    } finally {
      jasmine.clock().uninstall();
    }
    await settle();
    const asked = http.expectOne((r) => r.url.endsWith('/orders/5'));
    expect(asked.request.params.get('ticket_ids')).toBe('10,11');
    asked.flush({ data: { state: 'printed' } });
    await settle();
    expect(TestBed.inject(ToastService).success).toHaveBeenCalledOnceWith('La comanda ya salió.');
  });

  it('«Imprimir en este equipo» dice que falló si la hoja no se pudo armar', async () => {
    printGatewayBatch.and.resolveTo({ printedIds: [], failedIds: ['90'] });
    const printed = service.printHere(3);
    http
      .expectOne((r) => r.url.endsWith('/tasks/3/take'))
      .flush({ data: { id: 3, claim_id: 'c2', document_id: '90' } });
    // El motor de impresión se baja en ese momento.
    for (let i = 0; i < 50 && !printGatewayBatch.calls.any(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await settle();
    const finish = http.expectOne((r) => r.url.endsWith('/tasks/3/finish'));
    expect(finish.request.body.ok).toBeFalse();
    finish.flush({ data: null });
    await settle();
    await answerStatus(false);
    expect(await printed).toBeFalse();
  });
});
