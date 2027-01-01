import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { NEVER, defer, of, throwError } from 'rxjs';

import {
  DirectPrintService,
  LocalPrintRequest,
  PrintUnansweredError,
  printFailureMessage,
} from './direct-print.service';
import { DialogService } from '../../components/dialog/dialog.service';
import { savePrintDestinationPreference } from './print-device';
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
  let api: { send: jasmine.Spy; sendLocal: jasmine.Spy };
  let live: Record<
    | 'printsDirect'
    | 'announceSent'
    | 'announceMissingPrinter'
    | 'announceMissingRegister'
    | 'announceRejected',
    jasmine.Spy
  >;
  let direct: DirectPrintService;
  let confirmChoice: jasmine.Spy;

  const settle = async () => {
    for (let i = 0; i < 15; i++) await Promise.resolve();
  };
  const http = (status: number) => throwError(() => new HttpErrorResponse({ status }));
  const requestIds = () => api.send.calls.allArgs().map(([body]) => body.request_id);

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-24T15:00:00Z'));
    api = {
      send: jasmine.createSpy('send').and.returnValue(of({ jobs: [job], browser_documents: [] })),
      sendLocal: jasmine.createSpy('sendLocal').and.returnValue(of(job)),
    };
    live = {
      printsDirect: jasmine.createSpy('printsDirect').and.resolveTo(true),
      announceSent: jasmine.createSpy('announceSent').and.resolveTo(true),
      announceMissingPrinter: jasmine.createSpy('announceMissingPrinter'),
      announceMissingRegister: jasmine.createSpy('announceMissingRegister'),
      announceRejected: jasmine.createSpy('announceRejected'),
    };
    confirmChoice = jasmine.createSpy('confirmChoice').and.resolveTo('confirm');
    savePrintDestinationPreference('point');
    TestBed.configureTestingModule({
      providers: [
        { provide: VendixPrintApiService, useValue: api },
        { provide: VendixPrintLiveService, useValue: live },
        { provide: DialogService, useValue: { confirmChoice } },
      ],
    });
    direct = TestBed.inject(DirectPrintService);
  });
  afterEach(() => {
    jasmine.clock().uninstall();
    savePrintDestinationPreference('point');
  });

  it('sin Vendix Print, o con otro documento, no hace ninguna petición', async () => {
    expect(await direct.send({ ...TICKET, formatType: 'credit_note' })).toBeNull();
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
    expect(live.announceSent).toHaveBeenCalledOnceWith([job], undefined);
    // Una cuenta sale directo aunque la tienda solo haya elegido las cuentas.
    expect(live.printsDirect).toHaveBeenCalledOnceWith('pos_sale_ticket', 'bill');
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

  it('el tiquete automático de una remisión entra una vez, aunque lo pida otro equipo', async () => {
    const note = { formatType: 'dispatch_ticket', documentId: '55:note:91' };
    await direct.send({ ...note, automatic: true });
    expect(api.send.calls.mostRecent().args[0].request_id).toBeUndefined();
    // «Reimprimir» y el de la venta siguen igual.
    await direct.send({ ...note, automatic: false });
    expect(api.send.calls.mostRecent().args[0].request_id).toBeTruthy();
    await direct.send({ ...note, documentId: '55', automatic: true });
    expect(api.send.calls.mostRecent().args[0].request_id).toBeTruthy();
  });

  it('una salida automática con identificador fijo lo manda tal cual; a mano, no', async () => {
    const onceId = '00000037-0000-4000-8000-000000002710';
    const sale = { formatType: 'dispatch_ticket', documentId: 55, onceId };
    await direct.send({ ...sale, automatic: true });
    expect(api.send.calls.mostRecent().args[0].request_id).toBe(onceId);
    await direct.send({ ...sale, automatic: false });
    expect(api.send.calls.mostRecent().args[0].request_id).not.toBe(onceId);
  });

  it('dos toques seguidos son una sola hoja; volver a imprimir después es otra', async () => {
    await direct.send(TICKET);
    await direct.send(TICKET);
    jasmine.clock().tick(4_000);
    await direct.send(TICKET);
    const [first, second, later] = requestIds();
    expect(second).toBe(first);
    expect(later).not.toBe(first);
  });

  it('el mismo tiquete con otro rótulo es otra hoja', async () => {
    await direct.send({ ...TICKET, notices: ['pre_bill'] });
    await direct.send(TICKET);
    const [preBill, paid] = requestIds();
    expect(paid).not.toBe(preBill);
  });

  it('despacho, cierre de caja y documentos en hoja también salen directo; los demás no', async () => {
    for (const formatType of [
      'dispatch_ticket', 'dispatch_note', 'cash_session_close',
      'quotation', 'purchase_order', 'fiscal_electronic_invoice', 'dispatch_route',
    ]) {
      expect(await direct.send({ ...TICKET, formatType })).not.toBeNull();
    }
    expect(await direct.send({ ...TICKET, formatType: 'credit_note' })).toBeNull();
  });

  describe('qué eligió este dispositivo', () => {
    it('«Imprimir aquí» abre el navegador; la comanda que sale sola va igual a cocina', async () => {
      savePrintDestinationPreference('here');
      expect(await direct.send(TICKET)).toBeNull();
      expect(api.send).not.toHaveBeenCalled();
      expect((await direct.send(COMANDA))?.jobs).toEqual([job]);
      expect(confirmChoice).not.toHaveBeenCalled();
    });

    for (const preference of ['here', 'ask'] as const) {
      it(`la corrección de cocina va a cocina aunque el dispositivo diga «${preference}»`, async () => {
        savePrintDestinationPreference(preference);
        const correction = { ...COMANDA, documentId: '10:correction:101:1:3', automatic: false };
        expect((await direct.send(correction))?.jobs).toEqual([job]);
        expect(confirmChoice).not.toHaveBeenCalled();
      });
    }

    it('«Preguntar» respeta la respuesta, y cerrar la pregunta no imprime', async () => {
      savePrintDestinationPreference('ask');
      expect((await direct.send(TICKET))?.jobs).toEqual([job]);
      confirmChoice.and.resolveTo('cancel');
      expect(await direct.send({ ...TICKET, documentId: 82 })).toBeNull();
      confirmChoice.and.resolveTo('dismiss');
      expect(await direct.send({ ...TICKET, documentId: 83 })).toEqual({
        jobs: [],
        browserDocuments: [],
        announced: true,
      });
      expect(api.send).toHaveBeenCalledTimes(1);
      // Lo que sale solo no pregunta: nadie está mirando.
      await direct.send({ ...TICKET, documentId: 84, automatic: true });
      expect(confirmChoice).toHaveBeenCalledTimes(3);
    });

    it('en una masiva pregunta una sola vez', async () => {
      savePrintDestinationPreference('ask');
      for (const documentId of [1, 2, 3]) await direct.send({ ...TICKET, documentId, silent: true });
      expect(confirmChoice).toHaveBeenCalledTimes(1);
      expect(api.send).toHaveBeenCalledTimes(3);
    });

    it('sin punto de impresión no pregunta nada', async () => {
      savePrintDestinationPreference('ask');
      live.printsDirect.and.resolveTo(false);
      expect(await direct.send(TICKET)).toBeNull();
      expect(confirmChoice).not.toHaveBeenCalled();
    });
  });

  describe('hojas que arma la pantalla', () => {
    const SHEET: LocalPrintRequest = {
      document: 'pre_bill',
      documentId: 'cart',
      title: 'Ticket',
      html: '<html><body>1 café · 10:15:02</body></html>',
      copies: 2,
      widthMm: 80,
      printableWidthMm: 72,
      contentWidthMm: 72,
    };
    const ids = () => api.sendLocal.calls.allArgs().map(([body]) => body.request_id);

    it('la hoja que sale sola no pregunta dónde imprimir', async () => {
      savePrintDestinationPreference('ask');
      expect((await direct.sendLocal({ ...SHEET, automatic: true }))?.jobs).toEqual([job]);
      expect(confirmChoice).not.toHaveBeenCalled();
    });

    it('va a la impresora de las cuentas con su papel y sus copias', async () => {
      expect((await direct.sendLocal({ ...SHEET, orderId: 50 }))?.jobs).toEqual([job]);
      expect(live.printsDirect).toHaveBeenCalledOnceWith('bill');
      expect(api.sendLocal).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({
          document: 'pre_bill',
          document_id: 'cart',
          copies: 2,
          width_mm: 80,
          content_width_mm: 72,
          order_id: 50,
        }),
      );
    });

    it('un certificado va a su impresora de hojas y no habla de cajas', async () => {
      const certificate = { ...SHEET, document: 'withholding_practiced', documentId: 2026 } as const;
      expect((await direct.sendLocal(certificate))?.jobs).toEqual([job]);
      expect(live.printsDirect).toHaveBeenCalledOnceWith('withholding_practiced');
      api.sendLocal.and.returnValue(of(null));
      expect(await direct.sendLocal(certificate)).toBeNull();
      expect(live.announceMissingRegister).not.toHaveBeenCalled();
    });

    it('doble toque: una hoja aunque cambie la hora; si cambia el carrito, otra', async () => {
      await direct.sendLocal(SHEET);
      await direct.sendLocal({ ...SHEET, html: SHEET.html.replace('10:15:02', '10:15:03') });
      await direct.sendLocal({ ...SHEET, html: SHEET.html.replace('1 café', '2 café') });
      const [first, second, changed] = ids();
      expect(second).toBe(first);
      expect(changed).not.toBe(first);
    });

    it('sin impresora o rechazada, el navegador; sin respuesta, ninguno', async () => {
      api.sendLocal.and.returnValue(of(null));
      expect(await direct.sendLocal(SHEET)).toBeNull();
      expect(live.announceMissingRegister).toHaveBeenCalledTimes(1);
      api.sendLocal.and.returnValue(http(413));
      expect(await direct.sendLocal(SHEET)).toBeNull();
      // Un rechazo ya trae su propio aviso.
      expect(live.announceMissingRegister).toHaveBeenCalledTimes(1);
      expect(live.announceRejected).toHaveBeenCalledTimes(1);

      api.sendLocal.and.returnValue(http(0));
      const sent = direct.sendLocal(SHEET);
      const failed = expectAsync(sent).toBeRejectedWithError(PrintUnansweredError);
      await settle();
      jasmine.clock().tick(1_000);
      await failed;
    });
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
      // Sin permiso (403) todo sigue como siempre; lo demás se explica.
      expect(live.announceRejected).toHaveBeenCalledTimes(status === 403 ? 0 : 1);
    });
  }

  it('en una masiva, la rechazada no se confunde con no tener impresora', async () => {
    api.send.and.returnValue(http(404));
    expect(await direct.send({ ...TICKET, silent: true })).toEqual({
      jobs: [],
      browserDocuments: ['81'],
      announced: false,
    });
    api.send.and.returnValue(of({ jobs: [], browser_documents: ['81'] }));
    expect(await direct.send({ ...TICKET, silent: true })).toBeNull();
  });

  it('si nadie contestó, el aviso pide mirar la impresora', () => {
    expect(printFailureMessage(new PrintUnansweredError(), 'No se pudo')).toContain('Mira la impresora');
    expect(printFailureMessage(new Error('x'), 'No se pudo')).toBe('No se pudo');
  });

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

  for (const status of [403, 429, 500, 503]) {
    it(`sin respuesta y luego un ${status}: no sabemos si salió, no se abre el navegador`, async () => {
      let calls = 0;
      api.send.and.returnValue(defer(() => http(++calls === 1 ? 0 : status)));
      let failure: unknown;
      direct.send(TICKET).catch((error: unknown) => (failure = error));
      await settle();
      jasmine.clock().tick(1_000);
      await settle();
      expect(calls).toBe(2);
      expect(failure).toBeInstanceOf(PrintUnansweredError);
      expect(live.announceRejected).not.toHaveBeenCalled();
    });
  }

  it('un rechazo en el primer intento no se repite y sigue con el navegador', async () => {
    let calls = 0;
    api.send.and.returnValue(defer(() => (calls++, http(500))));
    expect(await direct.send(TICKET)).toBeNull();
    expect(calls).toBe(1);
    expect(live.announceRejected).toHaveBeenCalledTimes(1);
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
    jasmine.clock().tick(4_000);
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
