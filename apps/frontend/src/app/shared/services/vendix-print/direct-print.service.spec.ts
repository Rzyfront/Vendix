import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { NEVER, defer, of, throwError } from 'rxjs';

import { DirectPrintService } from './direct-print.service';
import { VendixPrintApiService } from './vendix-print-api.service';
import { VendixPrintLiveService } from './vendix-print-live.service';
import { PrintJob } from './vendix-print.models';

/**
 * Como cajero o mesero, quiero que la hoja salga sola en su impresora, una sola
 * vez; y si la tienda no usa Vendix Print, que todo siga como hoy.
 */
describe('DirectPrintService', () => {
  const job = { id: 1, copies: 1, printer: { id: 7, name: 'Cocina', agent_id: 1 } } as PrintJob;
  const TICKET = { formatType: 'pos_sale_ticket', documentId: 81, automatic: false };
  const COMANDA = { formatType: 'kitchen_ticket', documentId: 10, automatic: true };
  let api: { send: jasmine.Spy };
  let live: Record<'printsDirect' | 'announceSent' | 'announceMissingPrinter', jasmine.Spy>;
  let direct: DirectPrintService;

  const settle = async () => {
    for (let i = 0; i < 15; i++) await Promise.resolve();
  };
  const http = (status: number) => throwError(() => new HttpErrorResponse({ status }));
  const requestIds = () => api.send.calls.allArgs().map(([body]) => body.request_id);

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-24T15:00:00Z'));
    api = { send: jasmine.createSpy('send').and.returnValue(of({ jobs: [job], browser_documents: [] })) };
    live = {
      printsDirect: jasmine.createSpy('printsDirect').and.resolveTo(true),
      announceSent: jasmine.createSpy('announceSent').and.resolveTo(true),
      announceMissingPrinter: jasmine.createSpy('announceMissingPrinter'),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: VendixPrintApiService, useValue: api },
        { provide: VendixPrintLiveService, useValue: live },
      ],
    });
    direct = TestBed.inject(DirectPrintService);
  });
  afterEach(() => jasmine.clock().uninstall());

  it('sin Vendix Print, o con otro documento, no hace ninguna petición', async () => {
    expect(await direct.send({ ...TICKET, formatType: 'dispatch_ticket' })).toBeNull();
    expect(live.printsDirect).not.toHaveBeenCalled();
    live.printsDirect.and.resolveTo(false);
    expect(await direct.send(TICKET)).toBeNull();
    expect(api.send).not.toHaveBeenCalled();
  });

  it('manda el documento, avisa y no toca el navegador', async () => {
    const sent = await direct.send({ ...TICKET, notices: ['pre_bill'] });
    expect(sent).toEqual({ jobs: [job], browserDocuments: [], announced: true });
    expect(api.send).toHaveBeenCalledOnceWith({
      format_type: 'pos_sale_ticket',
      document_id: '81',
      trigger: 'manual',
      request_id: jasmine.stringMatching(/^[0-9a-f-]{36}$/),
      notices: ['pre_bill'],
    });
    expect(live.announceSent).toHaveBeenCalledOnceWith([job], 'Enviado a la impresora.');
  });

  it('la comanda automática va sin identificador (entra una vez) y sin aviso de más', async () => {
    await direct.send({ ...COMANDA, quiet: true });
    expect(api.send).toHaveBeenCalledOnceWith({
      format_type: 'kitchen_ticket',
      document_id: '10',
      trigger: 'auto',
    });
    expect(live.announceSent).toHaveBeenCalledOnceWith([job], null);
  });

  it('dos toques seguidos son dos copias: cada uno con su identificador', async () => {
    await direct.send(TICKET);
    await direct.send(TICKET);
    const [first, second] = requestIds();
    expect(first).not.toBe(second);
  });

  it('sin impresora para ese documento vuelve al navegador', async () => {
    api.send.and.returnValue(of({ jobs: [], browser_documents: ['81'] }));
    expect(await direct.send(TICKET)).toBeNull();
    expect(live.announceSent).not.toHaveBeenCalled();
    expect(live.announceMissingPrinter).not.toHaveBeenCalled();
  });

  it('una comanda de un área sin impresora dice por qué se abre el navegador', async () => {
    api.send.and.returnValue(of({ jobs: [], browser_documents: ['10'] }));
    expect(await direct.send(COMANDA)).toBeNull();
    expect(live.announceMissingPrinter).toHaveBeenCalledTimes(1);
  });

  for (const status of [400, 403, 404, 500]) {
    it(`si el servidor lo rechaza (${status}) imprime el navegador, sin insistir`, async () => {
      api.send.and.returnValue(http(status));
      expect(await direct.send(TICKET)).toBeNull();
      expect(api.send).toHaveBeenCalledTimes(1);
    });
  }

  it('si se corta la respuesta, repite el mismo envío y sale una vez', async () => {
    let calls = 0;
    api.send.and.returnValue(
      defer(() => (++calls === 1 ? http(0) : of({ jobs: [job], browser_documents: [] }))),
    );
    const sent = direct.send(TICKET);
    await settle();
    jasmine.clock().tick(1_000);
    expect((await sent)?.jobs).toEqual([job]);
    expect(calls).toBe(2);
    expect(api.send).toHaveBeenCalledTimes(1);
  });

  it('si nadie contesta lo dice, no pasa al navegador, y volver a tocar repite el mismo envío', async () => {
    api.send.and.returnValue(NEVER);
    const sent = direct.send(TICKET);
    let failed = false;
    sent.catch(() => (failed = true));
    await settle();
    jasmine.clock().tick(12_000);
    jasmine.clock().tick(1_000);
    jasmine.clock().tick(12_000);
    await settle();
    expect(failed).toBeTrue();

    api.send.and.returnValue(of({ jobs: [job], browser_documents: [] }));
    await direct.send(TICKET);
    await direct.send(TICKET);
    const [first, again, later] = requestIds();
    expect(again).toBe(first);
    expect(later).not.toBe(first);
  });

  it('pasados dos minutos ya es otra impresión', async () => {
    api.send.and.returnValue(NEVER);
    direct.send(TICKET).catch(() => undefined);
    await settle();
    jasmine.clock().tick(3 * 60_000);
    api.send.and.returnValue(of({ jobs: [job], browser_documents: [] }));
    await direct.send(TICKET);
    const [first, later] = requestIds();
    expect(later).not.toBe(first);
  });
});
