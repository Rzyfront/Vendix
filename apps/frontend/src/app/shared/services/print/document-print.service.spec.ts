import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { Observable, of, throwError } from 'rxjs';

import {
  PrintFormatType,
  StorePrintFormatDetail,
} from '../../../core/models/print-formats.model';
import { StoreSettingsFacade } from '../../../core/store/store-settings/store-settings.facade';
import { DocumentPrintService, PRE_BILL_NOTICE_HTML, PRINT_IFRAME_SANDBOX } from './document-print.service';
import { PrintGatewayClientService } from './print-gateway-client.service';
import { MmToPxService } from './mm-to-px.service';
import { DirectPrintService, PrintUnansweredError } from '../vendix-print/direct-print.service';
import { PrintJob } from '../vendix-print/vendix-print.models';
import { PrintDialogDetectorService } from './print-dialog-detector.service';

describe('DocumentPrintService Print Formats gates', () => {
  let service: DocumentPrintService;
  let gateway: jasmine.SpyObj<PrintGatewayClientService>;
  let settings: { receipts: jasmine.Spy; pos: jasmine.Spy; settings: jasmine.Spy };
  let sendDirect: jasmine.Spy;
  let sendLocal: jasmine.Spy;
  let announce: jasmine.Spy;

  const formatDetail = (
    formatType: PrintFormatType,
    options: { active?: boolean; autoPrint?: boolean } = {},
  ): StorePrintFormatDetail =>
    ({
      format_type: formatType,
      name: formatType,
      category: 'Test',
      is_active: options.active ?? true,
      gateway_enabled: true,
      is_customized: false,
      template_id: null,
      template_name: null,
      definition: {
        paper: {
          format: 'thermal_80',
          width_mm: 80,
          is_roll: true,
          copies: 1,
          auto_print: options.autoPrint,
        },
        sections: [],
      },
      overrides: null,
      available_tokens: [],
    }) as StorePrintFormatDetail;

  const resolved = (formatType: PrintFormatType) => ({
    format_type: formatType,
    document_id: 81,
    engine: 'html' as const,
    reason: 'no_fiscal_activation' as const,
    requires_invoice_emission: false,
  });

  beforeEach(() => {
    gateway = jasmine.createSpyObj<PrintGatewayClientService>(
      'PrintGatewayClientService',
      ['getFormatDetail', 'resolveDocument', 'renderDocument'],
    );
    settings = {
      // Stale legacy aliases intentionally remain true: Print Formats must win.
      receipts: jasmine.createSpy('receipts').and.returnValue({
        print_pos_ticket: true,
        print_receipt: true,
      }),
      pos: jasmine.createSpy('pos').and.returnValue({ auto_print_receipt: true }),
      settings: jasmine.createSpy('settings').and.returnValue({ invoicing: { pos: { auto_emit: false } } }),
    };

    // Una tienda sin Vendix Print: todo lo de este archivo sale por el navegador.
    sendDirect = jasmine.createSpy('send').and.resolveTo(null);
    sendLocal = jasmine.createSpy('sendLocal').and.resolveTo(null);
    announce = jasmine.createSpy('announce').and.resolveTo(false);
    TestBed.configureTestingModule({
      providers: [
        DocumentPrintService,
        { provide: PrintGatewayClientService, useValue: gateway },
        { provide: StoreSettingsFacade, useValue: settings },
        { provide: MmToPxService, useValue: {} },
        { provide: DirectPrintService, useValue: { send: sendDirect, sendLocal, announce } },
      ],
    });
    service = TestBed.inject(DocumentPrintService);
    spyOn(service as any, 'sendToPrinter').and.resolveTo();
  });

  it('blocks automatic printing when paper.auto_print is false despite legacy POS flags being true', async () => {
    gateway.getFormatDetail.and.returnValue(of(formatDetail('pos_sale_ticket', { autoPrint: false })));
    const fallback = jasmine.createSpy('fallback').and.resolveTo({
      documents: 1,
      pages: 1,
      copies: 1,
      format: 'thermal_80',
    });
    spyOn(service, 'print').and.callFake(fallback as any);

    const result = await service.printViaGateway({
      formatType: 'pos_sale_ticket',
      documentId: 81,
      trigger: 'automatic',
      fallbackRequest: { document: 'pos_ticket', body: '<p>POS</p>' },
    });

    expect(result).toEqual({ documents: 0, pages: 0, copies: 0, format: 'pos_sale_ticket' as any });
    expect(settings.pos).not.toHaveBeenCalled();
    expect(settings.receipts).not.toHaveBeenCalled();
    expect(gateway.renderDocument).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });

  it('does not send dispatch to the local fallback when its automatic format is disabled', async () => {
    gateway.getFormatDetail.and.returnValue(
      of(formatDetail('dispatch_ticket', { active: true, autoPrint: false })),
    );
    const localPrint = spyOn(service, 'print');

    const result = await service.printViaGateway({
      formatType: 'dispatch_ticket',
      documentId: 81,
      trigger: 'automatic',
      fallbackRequest: { document: 'dispatch_ticket', body: '<p>Dispatch</p>' },
    });

    expect(result?.documents).toBe(0);
    expect(gateway.renderDocument).not.toHaveBeenCalled();
    expect(localPrint).not.toHaveBeenCalled();
  });

  it('fails closed when the Print Format is inactive', async () => {
    gateway.getFormatDetail.and.returnValue(of(formatDetail('dispatch_ticket', { active: false })));
    expect(await service.canAutoPrint('dispatch_ticket')).toBeFalse();
  });

  it('reads the current Print Format each time instead of caching a prior auto-print choice', async () => {
    gateway.getFormatDetail.and.returnValues(
      of(formatDetail('dispatch_ticket', { autoPrint: false })),
      of(formatDetail('dispatch_ticket', { autoPrint: true })),
    );

    expect(await service.canAutoPrint('dispatch_ticket')).toBeFalse();
    expect(await service.canAutoPrint('dispatch_ticket')).toBeTrue();
    expect(gateway.getFormatDetail).toHaveBeenCalledTimes(2);
  });

  it('allows auto-print when paper.auto_print is absent (legacy Print Formats default)', async () => {
    gateway.getFormatDetail.and.returnValue(of(formatDetail('dispatch_ticket')));

    expect(await service.canAutoPrint('dispatch_ticket')).toBeTrue();
    expect(gateway.getFormatDetail).toHaveBeenCalledTimes(1);
  });

  // pos-venta-completada R5: ticket POS y FE POS son opt-in (ausente = apagado).
  it('R5: POS ticket with paper.auto_print absent does NOT auto-print', async () => {
    gateway.getFormatDetail.and.returnValue(of(formatDetail('pos_sale_ticket')));
    expect(await service.canAutoPrint('pos_sale_ticket')).toBeFalse();
  });

  it('R5: POS ticket with paper.auto_print explicitly true auto-prints, regardless of auto_emit', async () => {
    gateway.getFormatDetail.and.returnValue(of(formatDetail('pos_sale_ticket', { autoPrint: true })));
    expect(await service.canAutoPrint('pos_sale_ticket')).toBeTrue();
  });

  it('R6.2: POS e-invoice never auto-prints with auto_emit off, even with paper.auto_print true', async () => {
    gateway.getFormatDetail.and.returnValue(of(formatDetail('pos_electronic_invoice', { autoPrint: true })));
    expect(await service.canAutoPrint('pos_electronic_invoice')).toBeFalse();
  });

  it('R6.2: POS e-invoice auto-prints only with auto_emit on AND paper.auto_print true', async () => {
    settings.settings.and.returnValue({ invoicing: { pos: { auto_emit: true } } });
    gateway.getFormatDetail.and.returnValues(
      of(formatDetail('pos_electronic_invoice', { autoPrint: true })),
      of(formatDetail('pos_electronic_invoice')),
    );
    expect(await service.canAutoPrint('pos_electronic_invoice')).toBeTrue();
    // auto_emit ON + auto_print ausente/OFF: se emite sola pero no se imprime.
    expect(await service.canAutoPrint('pos_electronic_invoice')).toBeFalse();
  });

  it('fails closed when the current Print Format cannot be loaded', async () => {
    gateway.getFormatDetail.and.returnValue(throwError(() => new Error('offline')));
    expect(await service.canAutoPrint('dispatch_ticket')).toBeFalse();
  });

  it('readAutoPrint tells an unreadable setting from a plain «no»', async () => {
    const failure = (status: number) => throwError(() => new HttpErrorResponse({ status }));
    for (const status of [0, 503]) {
      gateway.getFormatDetail.and.returnValue(failure(status));
      await expectAsync(service.readAutoPrint('pos_sale_ticket')).toBeRejected();
      expect(await service.canAutoPrint('pos_sale_ticket')).toBeFalse();
    }
    gateway.getFormatDetail.and.returnValue(failure(403));
    expect(await service.readAutoPrint('pos_sale_ticket')).toBeFalse();
  });

  it('allows explicit manual printing with auto_print off without querying the auto gate', async () => {
    gateway.renderDocument.and.returnValue(of({ html: '<html>ticket</html>', copies: 1 } as any));
    const result = await service.printViaGateway({
      formatType: 'dispatch_ticket',
      documentId: 81,
      trigger: 'explicit',
    });

    expect(result?.documents).toBe(1);
    expect(gateway.getFormatDetail).not.toHaveBeenCalled();
    expect((service as any).sendToPrinter).toHaveBeenCalledWith(
      service.withGatewayPrintGuard('<html>ticket</html>'),
    );
  });

  it('does not bypass an inactive format with the local dispatch fallback after HTTP 403', async () => {
    gateway.renderDocument.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 403 })),
    );
    const fallback = jasmine.createSpy('fallback');
    spyOn(service, 'print').and.callFake(fallback as any);

    const result = await service.printViaGateway({
      formatType: 'dispatch_ticket',
      documentId: 81,
      trigger: 'explicit',
      fallbackRequest: { document: 'dispatch_ticket', body: '<p>Dispatch</p>' },
    });

    expect(result).toBeNull();
    expect(fallback).not.toHaveBeenCalled();
  });

  it('QUI-1358: cancels a render that does not answer within timeoutMs and prints nothing later', async () => {
    let cancelled = false;
    gateway.renderDocument.and.returnValue(new Observable<never>(() => () => (cancelled = true)));

    const result = await service.printViaGateway({
      formatType: 'kitchen_ticket',
      documentId: 7,
      trigger: 'explicit',
      timeoutMs: 10,
    });

    expect(result).toBeNull();
    expect(cancelled).toBeTrue();
  });

  it('uses the final fiscal-resolved format for the document auto-print gate', async () => {
    gateway.resolveDocument.and.returnValue(of(resolved('fiscal_electronic_invoice')) as any);
    gateway.getFormatDetail.and.returnValue(
      of(formatDetail('fiscal_electronic_invoice', { autoPrint: false })),
    );

    expect(await service.canAutoPrintDocument('pos_order', 81)).toBeFalse();
    expect(gateway.resolveDocument).toHaveBeenCalledWith('pos_order', 81, 'html');
    expect(gateway.getFormatDetail).toHaveBeenCalledWith('fiscal_electronic_invoice');
  });

  it('resolves fiscal routing before gating and skips rendering when its selected format is auto-disabled', async () => {
    // Emisión automática encendida: el corte lo decide el flag del formato.
    settings.settings.and.returnValue({ invoicing: { pos: { auto_emit: true } } });
    gateway.resolveDocument.and.returnValue(of(resolved('pos_electronic_invoice')) as any);
    gateway.getFormatDetail.and.returnValue(
      of(formatDetail('pos_electronic_invoice', { autoPrint: false })),
    );

    const result = await service.resolveAndPrint({
      documentType: 'pos_order',
      documentId: 81,
      trigger: 'automatic',
    });

    expect(result).toEqual({ documents: 0, pages: 0, copies: 0, format: 'pos_electronic_invoice' as any });
    expect(gateway.getFormatDetail).toHaveBeenCalledWith('pos_electronic_invoice');
    expect(gateway.renderDocument).not.toHaveBeenCalled();
  });

  it('preserves the automatic trigger when falling back from a non-403 dispatch gateway error', async () => {
    gateway.renderDocument.and.returnValue(throwError(() => new Error('gateway down')));
    gateway.getFormatDetail.and.returnValue(of(formatDetail('dispatch_ticket')));
    const localPrint = spyOn(service, 'print').and.resolveTo({
      documents: 1,
      pages: 1,
      copies: 1,
      format: 'thermal_80',
    });
    const fallbackRequest = { document: 'dispatch_ticket' as const, body: '<p>Dispatch</p>' };

    await service.printViaGateway({
      formatType: 'dispatch_ticket',
      documentId: 81,
      trigger: 'automatic',
      fallbackRequest,
    });

    expect(localPrint).toHaveBeenCalledWith({ ...fallbackRequest, trigger: 'automatic' });
  });

  it('normalizes gateway copy counts to an integer in the range 1..10', () => {
    expect(service.normalizeGatewayCopies(0)).toBe(1);
    expect(service.normalizeGatewayCopies(1)).toBe(1);
    expect(service.normalizeGatewayCopies(3)).toBe(3);
    expect(service.normalizeGatewayCopies(10)).toBe(10);
    expect(service.normalizeGatewayCopies(12)).toBe(10);
    expect(service.normalizeGatewayCopies(3.9)).toBe(3);
    expect(service.normalizeGatewayCopies(Number.NaN)).toBe(1);
    expect(service.normalizeGatewayCopies(undefined)).toBe(1);
  });

  it('materializes gateway copies in body order while preserving one document head and its assets', async () => {
    const html = '<html lang="es"><head><style>.logo{color:red}</style></head>' +
      '<body class="ticket"><article>A<img src="logo.png"></article>' +
      '<article>B</article></body></html>';
    gateway.renderDocument.and.returnValue(of({ html, copies: 3 } as any));

    const result = await service.printViaGateway({
      formatType: 'pos_sale_ticket',
      documentId: 81,
      trigger: 'explicit',
    });

    const sentHtml = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
    expect(result).toEqual({ documents: 1, pages: 3, copies: 3, format: 'pos_sale_ticket' as any });
    expect((service as any).sendToPrinter).toHaveBeenCalledTimes(1);
    expect(sentHtml.match(/<head>/gi)?.length).toBe(1);
    expect(sentHtml).toContain('<html lang="es">');
    expect(sentHtml).toContain('<style>.logo{color:red}</style>');
    expect(sentHtml).toContain('<body class="ticket">');
    expect(sentHtml).toContain('<img src="logo.png">');
    expect(sentHtml.indexOf('<article>A')).toBeLessThan(sentHtml.indexOf('<article>B'));
    expect(sentHtml.match(/<article>A/g)?.length).toBe(3);
    expect(sentHtml.match(/<article>B/g)?.length).toBe(3);
  });

  it('sends one body for zero/one copies and exactly ten for the maximum gateway count', async () => {
    for (const copies of [0, 1, 10]) {
      (service as any).sendToPrinter.calls.reset();
      gateway.renderDocument.and.returnValue(of({
        html: '<html><head><title>one head</title></head><body><p>Copy</p></body></html>',
        copies,
      } as any));

      const result = await service.printViaGateway({
        formatType: 'pos_sale_ticket',
        documentId: 81,
        trigger: 'explicit',
      });

      const sentHtml = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
      const expected = copies === 10 ? 10 : 1;
      expect(result?.copies).toBe(expected);
      expect(sentHtml.match(/<p>Copy<\/p>/g)?.length).toBe(expected);
      expect(sentHtml.match(/<head>/gi)?.length).toBe(1);
      expect((service as any).sendToPrinter).toHaveBeenCalledTimes(1);
    }
  });

  it('uses the same body-only expansion when resolving a fiscal document', async () => {
    gateway.resolveDocument.and.returnValue(of(resolved('pos_electronic_invoice')) as any);
    gateway.renderDocument.and.returnValue(of({
      html: '<html><head><style>p{color:blue}</style></head><body><p>Invoice</p></body></html>',
      copies: 3,
    } as any));

    const result = await service.resolveAndPrint({
      documentType: 'pos_order',
      documentId: 81,
      trigger: 'explicit',
    });

    const sentHtml = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
    expect(result).toEqual({ documents: 1, pages: 3, copies: 3, format: 'pos_electronic_invoice' as any });
    expect(sentHtml.match(/<head>/gi)?.length).toBe(1);
    expect(sentHtml.match(/<p>Invoice<\/p>/g)?.length).toBe(3);
    expect(sentHtml).toContain('<style>p{color:blue}</style>');
    expect((service as any).sendToPrinter).toHaveBeenCalledTimes(1);
  });

  // QUI-1324 — «Imprimir ticket»: una cuenta sin pagar sale con «Pre-cuenta»
  // pequeño; pagada, a crédito o FE, sale como siempre.
  describe('Imprimir ticket — Pre-cuenta (QUI-1324)', () => {
    const ticketHtml = '<html><head></head><body><p>Ticket</p></body></html>';
    const printTicket = async (
      target: Record<string, unknown>,
      withMarkPreBill = true,
    ): Promise<string> => {
      gateway.resolveDocument.and.returnValue(of({ ...resolved('pos_sale_ticket'), ...target }) as any);
      gateway.renderDocument.and.returnValue(of({ html: ticketHtml, copies: 1 } as any));
      await service.resolveAndPrint({
        documentType: 'pos_order',
        documentId: 81,
        trigger: 'explicit',
        ...(withMarkPreBill ? { markPreBill: true } : {}),
      });
      return (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
    };

    it('cuenta sin pagar: el tiquete POS lleva «Pre-cuenta» pequeño al inicio', async () => {
      const sent = await printTicket({ payment_pending: true });
      expect(sent).toContain(PRE_BILL_NOTICE_HTML);
      expect(sent).toContain('font-size:10px');
      expect(sent.indexOf('Pre-cuenta')).toBeLessThan(sent.indexOf('<p>Ticket</p>'));
    });

    it('cuenta pagada: sin «Pre-cuenta»', async () => {
      const sent = await printTicket({ payment_pending: false });
      expect(sent).not.toContain('Pre-cuenta');
      expect(sent).toContain('<p>Ticket</p>');
    });

    it('backend anterior sin payment_pending: sin «Pre-cuenta»', async () => {
      const sent = await printTicket({});
      expect(sent).not.toContain('Pre-cuenta');
    });

    it('con FE imprime la FE sin rótulo aunque llegue payment_pending', async () => {
      gateway.resolveDocument.and.returnValue(
        of({ ...resolved('pos_electronic_invoice'), payment_pending: true }) as any,
      );
      gateway.renderDocument.and.returnValue(of({ html: '<html><head></head><body><p>FE</p></body></html>', copies: 1 } as any));
      await service.resolveAndPrint({ documentType: 'pos_order', documentId: 81, trigger: 'explicit', markPreBill: true });
      const sent = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
      expect(gateway.renderDocument).toHaveBeenCalledWith('pos_electronic_invoice', 81, 'html');
      expect(sent).not.toContain('Pre-cuenta');
    });

    it('tienda con FE y cuenta sin pagar: «Pre-cuenta» y además el recuadro de copia informativa', async () => {
      const sent = await printTicket({ payment_pending: true, reason: 'fe_pending_emission', requires_invoice_emission: true });
      expect(sent).toContain(PRE_BILL_NOTICE_HTML);
      expect(sent).toContain('COPIA INFORMATIVA — NO ES FACTURA ELECTRÓNICA');
      expect(sent.indexOf('Pre-cuenta')).toBeLessThan(sent.indexOf('COPIA INFORMATIVA'));
      expect(sent.indexOf('COPIA INFORMATIVA')).toBeLessThan(sent.indexOf('<p>Ticket</p>'));
    });

    it('no regresión: tienda con FE y cuenta pagada conserva el recuadro de copia informativa', async () => {
      const sent = await printTicket({ payment_pending: false, reason: 'fe_pending_emission', requires_invoice_emission: true });
      expect(sent).toContain('COPIA INFORMATIVA — NO ES FACTURA ELECTRÓNICA');
      expect(sent).not.toContain('Pre-cuenta');
    });

    it('no regresión: sin markPreBill (post-venta, masiva) el tiquete sale sin rótulo', async () => {
      const sent = await printTicket({ payment_pending: true }, false);
      expect(sent).not.toContain('Pre-cuenta');
    });

    // QUI-1324 c3 — el backend solo consulta el pago si se pide.
    it('con markPreBill pide include_payment_status al resolver', async () => {
      await printTicket({ payment_pending: true });
      expect(gateway.resolveDocument).toHaveBeenCalledOnceWith('pos_order', 81, 'html', {
        includePaymentStatus: true,
      });
    });

    it('sin markPreBill (post-venta, masiva) no pide el estado del pago', async () => {
      await printTicket({}, false);
      expect(gateway.resolveDocument).toHaveBeenCalledOnceWith('pos_order', 81, 'html');
    });

    it('backend anterior que rechaza include_payment_status (400): reintenta sin él e imprime sin rótulo', async () => {
      gateway.resolveDocument.and.returnValues(
        throwError(() => new HttpErrorResponse({ status: 400 })) as any,
        of(resolved('pos_sale_ticket')) as any,
      );
      gateway.renderDocument.and.returnValue(of({ html: ticketHtml, copies: 1 } as any));
      await service.resolveAndPrint({ documentType: 'pos_order', documentId: 81, trigger: 'explicit', markPreBill: true });
      const sent = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
      expect(gateway.resolveDocument.calls.allArgs()).toEqual([
        ['pos_order', 81, 'html', { includePaymentStatus: true }],
        ['pos_order', 81, 'html'],
      ]);
      expect(sent).toContain('<p>Ticket</p>');
      expect(sent).not.toContain('Pre-cuenta');
    });

    it('otro error al resolver con el flag no se reintenta: se eleva', async () => {
      gateway.resolveDocument.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500 })) as any);
      await expectAsync(
        service.resolveAndPrint({ documentType: 'pos_order', documentId: 81, trigger: 'explicit', markPreBill: true }),
      ).toBeRejected();
      expect(gateway.resolveDocument).toHaveBeenCalledTimes(1);
      expect((service as any).sendToPrinter).not.toHaveBeenCalled();
    });
  });

  describe('Vendix Print', () => {
    const job = (id: number, copies = 1) => ({ id, copies }) as PrintJob;
    const printer = () => (service as any).sendToPrinter as jasmine.Spy;
    const kitchen = (over = {}) =>
      service.printViaGateway({ formatType: 'kitchen_ticket', documentId: 10, trigger: 'explicit', ...over });
    const html = (id: number | string) =>
      of({ html: `<html><head></head><body>${id}</body></html>`, copies: 1 } as any);

    it('la comanda sale directo en cada área, sin cuadro ni armarla aquí', async () => {
      sendDirect.and.resolveTo({ jobs: [job(1), job(2, 2)], browserDocuments: [], announced: true });
      expect(await kitchen()).toEqual({
        documents: 1, pages: 3, copies: 1, format: 'kitchen_ticket' as any, announced: true, direct: true,
      });
      expect(sendDirect).toHaveBeenCalledOnceWith({
        formatType: 'kitchen_ticket', documentId: 10, automatic: false, quiet: false,
      });
      expect(gateway.renderDocument).not.toHaveBeenCalled();
      expect(printer()).not.toHaveBeenCalled();
    });

    it('las áreas sin impresora salen aquí en un solo cuadro, solo con su parte', async () => {
      sendDirect.and.resolveTo({
        jobs: [job(1)], browserDocuments: ['10:station:12', '10:station:13'], announced: true,
      });
      gateway.renderDocument.and.callFake((_format, id) => html(id));
      expect((await kitchen())?.documents).toBe(1);
      expect(printer()).toHaveBeenCalledTimes(1);
      const [paper] = printer().calls.mostRecent().args;
      expect(paper).toContain('10:station:12');
      expect(paper).toContain('10:station:13');
    });

    it('si nadie contesta cuenta como falla y el navegador NO la imprime también', async () => {
      sendDirect.and.rejectWith(new Error('timeout'));
      spyOn(console, 'error');
      expect(await kitchen()).toBeNull();
      expect(printer()).not.toHaveBeenCalled();
      gateway.resolveDocument.and.returnValue(of(resolved('pos_sale_ticket')));
      await expectAsync(
        service.resolveAndPrint({ documentType: 'pos_order', documentId: 81 }),
      ).toBeRejected();
      expect(printer()).not.toHaveBeenCalled();
    });

    it('quien tiene otro camino se entera de que nadie contestó', async () => {
      sendDirect.and.rejectWith(new Error('timeout'));
      spyOn(console, 'error');
      await expectAsync(kitchen({ throwIfUnanswered: true })).toBeRejected();
    });

    it('una hoja de rollo armada aquí va a la impresora; en hoja carta, al navegador', async () => {
      const sheet = {
        document: 'layaway' as const,
        body: '<p>Plan</p>',
        title: 'Plan 1',
        direct: { document: 'layaway' as const, documentId: 4 },
      };
      sendLocal.and.resolveTo({ jobs: [job(1, 2)], browserDocuments: [], announced: true });
      await service.print({ ...sheet, overrides: { format: 'letter' } });
      expect(sendLocal).not.toHaveBeenCalled();
      expect(printer()).toHaveBeenCalledTimes(1);

      const result = await service.print({ ...sheet, overrides: { format: 'thermal_80', copies: 2 } });
      expect(result).toEqual(jasmine.objectContaining({ documents: 1, pages: 2, announced: true }));
      const [sent] = sendLocal.calls.mostRecent().args;
      expect(sent).toEqual(
        jasmine.objectContaining({ document: 'layaway', documentId: 4, copies: 2, widthMm: 80 }),
      );
      expect(sent.automatic).toBeUndefined();
      await service.print({ ...sheet, overrides: { format: 'thermal_80', copies: 1 }, trigger: 'automatic' });
      expect(sendLocal.calls.mostRecent().args[0].automatic).toBeTrue();
      // Las copias las saca la impresora: la hoja va una vez.
      expect(sent.html.match(/<p>Plan<\/p>/g)?.length).toBe(1);
      expect(printer()).toHaveBeenCalledTimes(1);
    });

    it('un certificado sale directo en su propia hoja; en rollo, por el navegador', async () => {
      const sheet = {
        document: 'withholding_certificate' as const,
        body: '<p>Certificado</p>',
        title: 'Certificado 2026',
        direct: { document: 'withholding_practiced' as const, documentId: 2026 },
      };
      sendLocal.and.resolveTo({ jobs: [job(1)], browserDocuments: [], announced: true });
      expect((await service.print(sheet)).format).toBe('a4');
      const [sent] = sendLocal.calls.mostRecent().args;
      expect(sent).toEqual(jasmine.objectContaining({ document: 'withholding_practiced', widthMm: 210 }));
      // De aquí lee el servidor el tamaño y los márgenes.
      expect(sent.html).toMatch(/@page \{ size: (A4|210mm 297mm); margin: 20mm 20mm 20mm 20mm; \}/i);
      expect(printer()).not.toHaveBeenCalled();

      await service.print({ ...sheet, overrides: { format: 'thermal_80' } });
      expect(sendLocal).toHaveBeenCalledTimes(1);
      expect(printer()).toHaveBeenCalledTimes(1);
      sendLocal.and.resolveTo(null);
      await service.print(sheet);
      expect(printer()).toHaveBeenCalledTimes(2);
    });

    it('un separado en A4 de fábrica sale en el rollo de los tickets si hay impresora', async () => {
      const sheet = {
        document: 'layaway' as const,
        body: '<div class="container">Plan</div>',
        title: 'Plan 1',
        styles: '.hoja{}',
        direct: { document: 'layaway' as const, documentId: 4, rollStyles: '.rollo{}' },
      };
      // Sin impresora: el navegador, en su hoja de siempre.
      const browser = await service.print(sheet);
      expect(browser.format).toBe('a4');
      const [html] = printer().calls.mostRecent().args;
      expect(html).not.toContain('.rollo{}');

      sendLocal.and.resolveTo({ jobs: [job(1)], browserDocuments: [], announced: true });
      const result = await service.print(sheet);
      expect(result.format).toBe('thermal_80');
      const [sent] = sendLocal.calls.mostRecent().args;
      expect(sent).toEqual(jasmine.objectContaining({ widthMm: 80, printableWidthMm: 72, contentWidthMm: 69 }));
      expect(sent.html).toContain('.hoja{}.rollo{}');
      expect(printer()).toHaveBeenCalledTimes(1);
    });

    it('en la masiva, una rechazada va al navegador y las demás siguen directo', async () => {
      gateway.renderDocument.and.returnValue(
        of({ html: '<html><head></head><body>R2</body></html>', copies: 1 } as any),
      );
      sendDirect.and.callFake(({ documentId }) =>
        Promise.resolve({
          jobs: documentId === 2 ? [] : [job(Number(documentId))],
          browserDocuments: [],
          announced: false,
        }),
      );
      const result = await service.printGatewayBatch({ formatType: 'dispatch_note', documentIds: [1, 2, 3] });
      expect(result).toEqual({ printedIds: [1, 3, 2], failedIds: [] });
      expect(gateway.renderDocument).toHaveBeenCalledOnceWith('dispatch_note', 2, 'html');
      expect(printer()).toHaveBeenCalledTimes(1);
    });

    it('varias seguidas: en orden, directo, y un solo aviso', async () => {
      sendDirect.and.callFake(({ documentId }) =>
        Promise.resolve({ jobs: [job(Number(documentId))], browserDocuments: [], announced: false }),
      );
      const result = await service.printGatewayBatch({ formatType: 'dispatch_note', documentIds: [3, 1, 2] });
      expect(result).toEqual({ printedIds: [3, 1, 2], failedIds: [] });
      expect(announce).toHaveBeenCalledOnceWith([job(3), job(1), job(2)], null);
      expect(gateway.renderDocument).not.toHaveBeenCalled();
      expect(printer()).not.toHaveBeenCalled();
    });

    it('en la masiva, la que nadie contestó queda como fallida y no sale por el navegador', async () => {
      spyOn(console, 'error');
      sendDirect.and.callFake(({ documentId }) =>
        documentId === 2
          ? Promise.reject(new PrintUnansweredError())
          : Promise.resolve({ jobs: [job(Number(documentId))], browserDocuments: [], announced: false }),
      );
      const result = await service.printGatewayBatch({ formatType: 'dispatch_note', documentIds: [1, 2, 3] });
      expect(result).toEqual({ printedIds: [1, 3], failedIds: [2], unansweredIds: [2] });
      expect(printer()).not.toHaveBeenCalled();
    });

    it('si nadie contesta dos seguidas, no insiste con el resto', async () => {
      spyOn(console, 'error');
      sendDirect.and.callFake(() => Promise.reject(new PrintUnansweredError()));
      const result = await service.printGatewayBatch({ formatType: 'dispatch_note', documentIds: [1, 2, 3, 4] });
      expect(result).toEqual({ printedIds: [], failedIds: [1, 2, 3, 4], unansweredIds: [1, 2] });
      expect(sendDirect).toHaveBeenCalledTimes(2);
      expect(printer()).not.toHaveBeenCalled();
    });

    it('solo directo: dice si salió y nunca abre el navegador', async () => {
      sendDirect.and.resolveTo({ jobs: [job(1)], browserDocuments: [], announced: true });
      expect(await service.printDirectOnly('dispatch_note', 7)).toBeTrue();
      expect(sendDirect).toHaveBeenCalledOnceWith({ formatType: 'dispatch_note', documentId: 7, automatic: false });
      // Plantilla en hoja carta, sin impresora o sin permiso.
      sendDirect.and.resolveTo(null);
      expect(await service.printDirectOnly('dispatch_note', 7)).toBeFalse();
      expect(gateway.renderDocument).not.toHaveBeenCalled();
      expect(printer()).not.toHaveBeenCalled();
    });

    it('la impresión automática apagada tampoco sale por Vendix Print', async () => {
      gateway.getFormatDetail.and.returnValue(of(formatDetail('kitchen_ticket', { autoPrint: false })));
      expect((await kitchen({ trigger: 'automatic' }))?.documents).toBe(0);
      expect(sendDirect).not.toHaveBeenCalled();
    });

    it('el tiquete viaja con los rótulos que hoy pone el navegador', async () => {
      sendDirect.and.resolveTo({ jobs: [job(1)], browserDocuments: [], announced: true });
      gateway.resolveDocument.and.returnValue(
        of({ ...resolved('pos_sale_ticket'), reason: 'fe_pending_emission', payment_pending: true } as any),
      );
      await service.resolveAndPrint({ documentType: 'pos_order', documentId: 81, markPreBill: true });
      expect(sendDirect).toHaveBeenCalledOnceWith({
        formatType: 'pos_sale_ticket',
        documentId: 81,
        automatic: false,
        quiet: false,
        notices: ['fe_pending', 'pre_bill'],
      });
      expect(gateway.renderDocument).not.toHaveBeenCalled();
    });
  });

  it('applies requested copies to a full gateway HTML document, and leaves no-body HTML alone for one copy', async () => {
    const html = '<html data-format="draft"><head><title>draft</title></head><body><p>Draft</p></body></html>';
    await service.printGatewayHtml(html, 3);
    const sentHtml = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
    expect(sentHtml.match(/<p>Draft<\/p>/g)?.length).toBe(3);
    expect(sentHtml.match(/<head>/gi)?.length).toBe(1);

    (service as any).sendToPrinter.calls.reset();
    await service.printGatewayHtml('<html><head><title>legacy</title></head></html>', 0);
    expect((service as any).sendToPrinter).toHaveBeenCalledTimes(1);
    const legacySent = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
    expect(legacySent).toContain('<title>legacy</title>');
    expect(legacySent).toContain('data-vx-print-guard');
  });

  it('rejects multi-copy gateway HTML without a body instead of cloning full documents', async () => {
    await expectAsync(service.printGatewayHtml('<html><head></head></html>', 2))
      .toBeRejectedWithError(/no <body>/i);
    expect((service as any).sendToPrinter).not.toHaveBeenCalled();
  });

  it('rejects, instead of resolving silently, when the print iframe has no document', async () => {
    (service as any).sendToPrinter.and.callThrough();
    const iframe = window.document.createElement('iframe');
    Object.defineProperty(iframe, 'contentDocument', { value: null });
    Object.defineProperty(iframe, 'contentWindow', { value: null });
    spyOn(window.document, 'createElement').and.returnValue(iframe);

    await expectAsync(
      service.printGatewayHtml('<html><head></head><body><p>A</p></body></html>', 1),
    ).toBeRejectedWithError('No se pudo preparar el documento de impresión.');
    expect(iframe.isConnected).toBeFalse();
  });

  describe('print dialog reading (QUI-951)', () => {
    let view: jasmine.SpyObj<Pick<Window, 'focus' | 'print' | 'addEventListener'>>;
    let detector: PrintDialogDetectorService;

    beforeEach(() => {
      (service as any).sendToPrinter.and.callThrough();
      spyOn(service as any, 'awaitDocumentReady').and.resolveTo();
      view = jasmine.createSpyObj('view', ['focus', 'print', 'addEventListener']);
      const iframe = window.document.createElement('iframe');
      Object.defineProperty(iframe, 'contentDocument', {
        value: jasmine.createSpyObj('doc', ['open', 'write', 'close']),
      });
      Object.defineProperty(iframe, 'contentWindow', { value: view });
      spyOn(window.document, 'createElement').and.returnValue(iframe);
      detector = TestBed.inject(PrintDialogDetectorService);
    });

    afterEach(() => window.document.querySelectorAll('iframe').forEach((f) => f.remove()));

    const rollHtml =
      '<html><head><style>@page { size: 80mm auto; margin: 0; }</style></head><body><p>A</p></body></html>';

    it('still calls print() and records how long it blocked', async () => {
      spyOn(detector, 'recordPrintDuration');

      await service.printGatewayHtml(rollHtml, 1);

      expect(view.print).toHaveBeenCalledTimes(1);
      expect(detector.recordPrintDuration).toHaveBeenCalledTimes(1);
    });

    it('a production print has no sandbox attribute, as before (r9 H7)', async () => {
      await service.printGatewayHtml(rollHtml, 1);

      const created = (window.document.createElement as jasmine.Spy).calls.mostRecent().returnValue as HTMLIFrameElement;
      expect(created.hasAttribute('sandbox')).toBeFalse();
      expect(view.print).toHaveBeenCalledTimes(1);
    });

    it('a Templates editor print runs in a sandboxed iframe without scripts (r2 H11, r9 H7)', async () => {
      await service.printGatewayHtml(rollHtml, 1, { detectDialog: false, sandbox: true });

      const created = (window.document.createElement as jasmine.Spy).calls.mostRecent().returnValue as HTMLIFrameElement;
      const tokens = (created.getAttribute('sandbox') ?? '').split(/\s+/);
      expect(tokens).toContain('allow-same-origin');
      expect(tokens).toContain('allow-modals');
      expect(tokens).not.toContain('allow-scripts');
      expect(view.print).toHaveBeenCalledTimes(1);
    });

    it('print() with sandbox: true runs sandboxed (r9 H7)', async () => {
      await service.print({ document: 'pos_ticket', body: '<p>A</p>', sandbox: true });
      const created = (window.document.createElement as jasmine.Spy).calls.mostRecent().returnValue as HTMLIFrameElement;
      expect(created.hasAttribute('sandbox')).toBeTrue();
    });

    it('print() without sandbox keeps the plain iframe (r9 H7)', async () => {
      await service.print({ document: 'pos_ticket', body: '<p>A</p>' });
      const created = (window.document.createElement as jasmine.Spy).calls.mostRecent().returnValue as HTMLIFrameElement;
      expect(created.hasAttribute('sandbox')).toBeFalse();
    });

    it('prints even if the reading throws', async () => {
      spyOn(detector, 'recordPrintDuration').and.throwError('storage');

      await expectAsync(service.printGatewayHtml(rollHtml, 1)).toBeResolved();
      expect(view.print).toHaveBeenCalledTimes(1);
    });

    it('does not read bulk jobs, whose print() can block long without a dialog', async () => {
      spyOn(detector, 'recordPrintDuration');

      await (service as any).sendToPrinter('<html><body>lote</body></html>', { detectDialog: false });

      expect(view.print).toHaveBeenCalledTimes(1);
      expect(detector.recordPrintDuration).not.toHaveBeenCalled();
    });

    it('does not feed the reading when the caller asks for detectDialog: false (editor prints, r3 H1)', async () => {
      spyOn(detector, 'recordPrintDuration');

      await service.printGatewayHtml(rollHtml, 1, { detectDialog: false });

      expect(view.print).toHaveBeenCalledTimes(1);
      expect(detector.recordPrintDuration).not.toHaveBeenCalled();
    });

    it('does not read sheet documents, whose layout can block print() without a dialog', async () => {
      spyOn(detector, 'recordPrintDuration');

      await service.printGatewayHtml(
        '<html><head><style>@page { size: letter; margin: 10mm; }</style></head><body><p>A</p></body></html>',
        1,
      );

      expect(view.print).toHaveBeenCalledTimes(1);
      expect(detector.recordPrintDuration).not.toHaveBeenCalled();
    });
  });

  it('preserves replacement-token sequences literally when expanding body content', async () => {
    const literal = "$& $` $' $$";
    const html = `<html><head><title>tokens</title></head><body><p>${literal}</p></body></html>`;

    await service.printGatewayHtml(html, 3);

    const sentHtml = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
    expect(sentHtml.match(/\$& \$` \$' \$\$/g)?.length).toBe(3);
    expect(sentHtml.match(/<head>/gi)?.length).toBe(1);
  });

  describe('print geometry', () => {
    const withPrinting = (printing: Record<string, unknown>) =>
      settings.receipts.and.returnValue({ printing });

    it('resolves thermal_80 to a 69 mm content width (72 printable, 1.5 per side) and emits it in the HTML', () => {
      withPrinting({ pos_ticket: { format: 'thermal_80', copies: 1 } });
      const config = service.resolveConfig('pos_ticket');
      expect(config.paperWidthMm).toBe(80);
      expect(config.widthMm).toBe(80);
      expect(config.contentWidthMm).toBe(69);
      const html = service.buildDocumentHtml(config, '<p>x</p>');
      expect(html).toContain('width: 69mm');
      expect(html).toContain('class="vx-print-root"');
    });

    it('resolves thermal_58 to a 45 mm content width', () => {
      withPrinting({ pos_ticket: { format: 'thermal_58', copies: 1 } });
      const config = service.resolveConfig('pos_ticket');
      expect(config.contentWidthMm).toBe(45);
      expect(service.buildDocumentHtml(config, '<p>x</p>')).toContain('width: 45mm');
    });

    it('honours a stored printable_width_mm on a roll', () => {
      withPrinting({ pos_ticket: { format: 'thermal_80', printable_width_mm: 64, copies: 1 } });
      const config = service.resolveConfig('pos_ticket');
      expect(config.printableWidthMm).toBe(64);
      expect(config.contentWidthMm).toBe(61);
      expect(service.buildDocumentHtml(config, '<p>x</p>')).toContain('width: 61mm');
    });

    it('the calibration ruler uses the whole printable width (QUI-1508)', () => {
      withPrinting({ pos_ticket: { format: 'thermal_80', copies: 1 } });
      const config = service.resolveConfig('pos_ticket', { printableWidthMm: 76, marginMm: 0, edgeToEdge: true });
      expect(config.contentWidthMm).toBe(76);
    });

    it('never lets a sheet margin go below 5 mm', () => {
      withPrinting({ sales_order: { format: 'a4', margin_mm: 0, copies: 1 } });
      const config = service.resolveConfig('sales_order');
      expect(config.margins.top).toBeGreaterThanOrEqual(5);
      expect(config.margins.right).toBeGreaterThanOrEqual(5);
      expect(config.margins.bottom).toBeGreaterThanOrEqual(5);
      expect(config.margins.left).toBeGreaterThanOrEqual(5);
    });

    it('buildDocumentHtml carries the base overflow guard', () => {
      withPrinting({ pos_ticket: { format: 'thermal_80', copies: 1 } });
      const html = service.buildDocumentHtml(service.resolveConfig('pos_ticket'), '<p>x</p>');
      expect(html).toContain('table-layout: fixed');
      expect(html).toContain('<meta charset="utf-8">');
      expect(html).toContain('box-sizing: border-box');
    });

    it('injects the gateway guard once, without touching @page', () => {
      const html = '<html><head><style>@page{size:80mm auto;margin:0 4mm}</style></head><body><p>a</p></body></html>';
      const once = service.withGatewayPrintGuard(html);
      expect(once).toContain('@page{size:80mm auto;margin:0 4mm}');
      expect(once.match(/data-vx-print-guard/g)?.length).toBe(1);
      expect(service.withGatewayPrintGuard(once)).toBe(once);
    });
  });
  describe('printGatewayBatch', () => {
    const doc = (label: string) =>
      `<html><head><style>.n{}</style></head><body class="note"><p>${label}</p></body></html>`;

    it('prints every document in one dialog, one sheet each, with one head', async () => {
      gateway.renderDocument.and.callFake(((_f: PrintFormatType, id: number | string) =>
        of({ html: doc(`R-${id}`), copies: 1 } as any)) as any);

      const result = await service.printGatewayBatch({
        formatType: 'dispatch_note',
        documentIds: [1, 2, 3],
      });

      expect(result).toEqual({ printedIds: [1, 2, 3], failedIds: [] });
      expect(gateway.renderDocument.calls.allArgs().map((a) => a[0])).toEqual([
        'dispatch_note',
        'dispatch_note',
        'dispatch_note',
      ]);
      expect((service as any).sendToPrinter).toHaveBeenCalledTimes(1);
      const sent = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
      expect(sent.match(/<head>/gi)?.length).toBe(1);
      expect(sent.indexOf('R-1')).toBeLessThan(sent.indexOf('R-2'));
      expect(sent.indexOf('R-2')).toBeLessThan(sent.indexOf('R-3'));
      expect(sent.match(/break-before: page/g)?.length).toBe(2);
      expect(sent).toContain('<body class="note">');
    });

    it('reports a document that fails to render and still prints the rest', async () => {
      gateway.renderDocument.and.callFake(((_f: PrintFormatType, id: number | string) =>
        id === 2
          ? throwError(() => new Error('render failed'))
          : of({ html: doc(`R-${id}`), copies: 1 } as any)) as any);

      const result = await service.printGatewayBatch({
        formatType: 'dispatch_note',
        documentIds: [1, 2, 3],
      });

      expect(result).toEqual({ printedIds: [1, 3], failedIds: [2] });
      const sent = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
      expect(sent).not.toContain('R-2');
    });

    describe('sheet watermark (QUI-1200 r2 H1)', () => {
      const layer = (src: string) =>
        `<div class="vx-watermark-layer" aria-hidden="true" data-section-id="wm"><img class="vx-watermark" src="${src}" alt="" style="opacity: 0.1;" /></div>`;
      const sheet = (label: string, src: string | null) =>
        `<html><head><style>@media print { .vx-watermark-layer { position: fixed; } }</style></head>` +
        `<body><div class="print-container is-sheet">${src ? layer(src) : ''}<p>${label}</p></div></body></html>`;
      const fixedLayers = (html: string) =>
        (html.match(/<div class="vx-watermark-layer" aria-hidden/g) ?? []).length;
      const localLayers = (html: string) =>
        (html.match(/<div class="vx-watermark-layer" style="position: absolute;"/g) ?? []).length;

      it('keeps ONE fixed layer for a batch of 3 documents with the same watermark', async () => {
        gateway.renderDocument.and.callFake(((_f: PrintFormatType, id: number | string) =>
          of({ html: sheet(`R-${id}`, 'wm.png'), copies: 1 } as any)) as any);

        await service.printGatewayBatch({ formatType: 'dispatch_note', documentIds: [1, 2, 3] });

        const sent = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
        expect(fixedLayers(sent)).toBe(1);
        expect(localLayers(sent)).toBe(0);
        expect(sent.indexOf('vx-watermark-layer')).toBeLessThan(sent.indexOf('R-1'));
        expect(sent).toContain('R-3');
      });

      it('keeps ONE fixed layer for 2 copies of a sheet document', async () => {
        await service.printGatewayHtml(sheet('Factura', 'wm.png'), 2);

        const sent = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
        expect(sent.match(/<p>Factura<\/p>/g)?.length).toBe(2);
        expect(fixedLayers(sent)).toBe(1);
      });

      it('leaves no fixed layer when the documents carry different watermarks or none', async () => {
        const srcs: Record<number, string | null> = { 1: 'a.png', 2: 'b.png', 3: null };
        gateway.renderDocument.and.callFake(((_f: PrintFormatType, id: number) =>
          of({ html: sheet(`R-${id}`, srcs[id]), copies: 1 } as any)) as any);

        await service.printGatewayBatch({ formatType: 'dispatch_note', documentIds: [1, 2, 3] });

        const sent = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
        expect(fixedLayers(sent)).toBe(0);
        expect(localLayers(sent)).toBe(2);
        expect(sent.indexOf('a.png')).toBeLessThan(sent.indexOf('R-1'));
        expect(sent.indexOf('b.png')).toBeGreaterThan(sent.indexOf('R-1'));
        expect(sent.indexOf('b.png')).toBeLessThan(sent.indexOf('R-2'));
      });

      it('leaves each roll ticket copy with its own (absolute) layer', async () => {
        const roll = sheet('Ticket', 'wm.png').replace('is-sheet', 'is-roll');
        await service.printGatewayHtml(roll, 2);

        const sent = (service as any).sendToPrinter.calls.mostRecent().args[0] as string;
        expect(fixedLayers(sent)).toBe(2);
      });
    });

    it('aborts the whole batch when the format is inactive (403)', async () => {
      gateway.renderDocument.and.returnValue(
        throwError(() => new HttpErrorResponse({ status: 403 })),
      );

      const result = await service.printGatewayBatch({
        formatType: 'dispatch_note',
        documentIds: [1, 2],
      });

      expect(result).toBeNull();
      expect((service as any).sendToPrinter).not.toHaveBeenCalled();
    });
  });
});

/**
 * QUI-1199 r8 H18 · The sandbox of the print iframe, in the real browser of the
 * test run: print() still starts (`beforeprint`), and the parent can still read
 * the document. Without `allow-modals` the browser ignores print().
 */
describe('print iframe sandbox in a real browser', () => {
  async function printWith(sandbox: string): Promise<{ started: boolean; readable: boolean }> {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', sandbox);
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument!;
    doc.open();
    doc.write('<html><body><p>Ticket de venta</p></body></html>');
    doc.close();
    let started = false;
    iframe.contentWindow!.addEventListener('beforeprint', () => (started = true));
    iframe.contentWindow!.print();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const readable = iframe.contentDocument?.body?.textContent === 'Ticket de venta';
    iframe.remove();
    return { started, readable };
  }

  it('lets print() start and the parent read the document', async () => {
    expect(await printWith(PRINT_IFRAME_SANDBOX)).toEqual({ started: true, readable: true });
  });

  it('without allow-modals the browser ignores print() (why the keyword is there)', async () => {
    expect((await printWith('allow-same-origin')).started).toBeFalse();
  });
});
