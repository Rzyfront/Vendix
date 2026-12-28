/**
 * GEMELO DECLARADO — el mismo cuerpo de casos corre en
 * `apps/mobile/src/features/pos/services/pos-ticket.service.spec.ts` y en
 * `apps/backend/.../print-formats/services/fiscal-invoice-pdf-render.service.spec.ts`.
 * Si este pasa y alguno de aquellos no, los tiquetes divergieron.
 *
 * Num. 12 del art. 11 de la Res. DIAN 000165/2023 — cuatro calidades, y sólo
 * «cuando corresponda». El tiquete NO declara régimen: «Responsable de IVA» /
 * «No responsable de IVA» venían del art. 506 E.T., derogado por la Ley
 * 1943/2018 (art. 122) y la Ley 2010/2019 (art. 160). El defecto medido: Pollo
 * Árabe, restaurante responsable únicamente de INC, imprimía una obligación
 * tributaria que no tiene.
 */
import { firstValueFrom, of } from 'rxjs';
import { PrintUnansweredError } from '../../../../../shared/services/vendix-print/direct-print.service';
import {
  PosTicketService,
  TicketBatchPrintCancelledError,
  TicketBatchPrintError,
  resolveFiscalQualitiesLine,
} from './pos-ticket.service';
import type { TicketData } from '../models/ticket.model';

describe('resolveFiscalQualitiesLine (num. 12 art. 11 Res. 000165/2023)', () => {
  it('Pollo Árabe (INC, sin O-13/O-15/O-23/O-47) ⇒ ninguna línea', () => {
    expect(
      resolveFiscalQualitiesLine([
        'O-05',
        'O-07',
        'O-14',
        'O-33',
        'O-42',
        'O-52',
        'O-55',
      ]),
    ).toBe('');
  });

  it('la leyenda derogada no se reemplaza por «No responsable de IVA»', () => {
    expect(resolveFiscalQualitiesLine(['O-49'])).toBe('');
    expect(resolveFiscalQualitiesLine(['O-48'])).toBe('');
  });

  it('gran contribuyente + autorretenedor ⇒ dos calidades en el orden del num. 12', () => {
    expect(resolveFiscalQualitiesLine(['O-15', 'O-13'])).toBe(
      'Autorretenedor del Impuesto sobre la Renta y Complementarios | Gran contribuyente',
    );
  });

  it('régimen SIMPLE ⇒ su calidad', () => {
    expect(resolveFiscalQualitiesLine(['O-47'])).toBe(
      'Contribuyente del Régimen Simple de Tributación (SIMPLE)',
    );
  });

  it('agente retenedor de IVA ⇒ su calidad', () => {
    expect(resolveFiscalQualitiesLine(['O-23'])).toBe(
      'Agente retenedor del Impuesto sobre las Ventas (IVA)',
    );
  });

  it('normaliza la casilla 53 cruda', () => {
    expect(resolveFiscalQualitiesLine(['13', '15'])).toBe(
      resolveFiscalQualitiesLine(['O-13', 'O-15']),
    );
    expect(resolveFiscalQualitiesLine(['o-47'])).toBe(
      'Contribuyente del Régimen Simple de Tributación (SIMPLE)',
    );
  });

  it('tolera vacío, ausente y entradas no-string', () => {
    expect(resolveFiscalQualitiesLine([])).toBe('');
    expect(resolveFiscalQualitiesLine(undefined)).toBe('');
    expect(resolveFiscalQualitiesLine(null)).toBe('');
    expect(resolveFiscalQualitiesLine([null, 13, {}])).toBe('');
  });
});

describe('PosTicketService — automatic print trigger', () => {
  const createService = (documentPrint: any): PosTicketService => {
    const service = Object.create(PosTicketService.prototype) as any;
    service.documentPrint = documentPrint;
    service.defaultPrinterConfig = {
      name: 'Default Thermal Printer',
      type: 'thermal',
      paperWidth: 80,
      format: 'thermal_80',
      copies: 1,
      autoPrint: true,
      printHeader: true,
      printFooter: true,
      printBarcode: true,
    };
    return service as PosTicketService;
  };

  const documentPrintMock = () => ({
    canAutoPrintDocument: jasmine.createSpy('canAutoPrintDocument'),
    resolveConfig: jasmine.createSpy('resolveConfig').and.returnValue({
      format: 'thermal_80', widthMm: 80, isRoll: true, copies: 1,
    }),
    resolveAndPrint: jasmine.createSpy('resolveAndPrint'),
  });

  it('shouldAutoPrint delegates by POS document id to the central gate', async () => {
    const print = documentPrintMock();
    print.canAutoPrintDocument.and.returnValue(Promise.resolve(false));
    const service = createService(print);

    expect(await service.shouldAutoPrint(42)).toBe(false);
    expect(print.canAutoPrintDocument).toHaveBeenCalledWith('pos_order', 42);
  });

  it('sends automatic trigger and returns false when the final central gate omits printing', async () => {
    const print = documentPrintMock();
    print.resolveAndPrint.and.returnValue(Promise.resolve({
      documents: 0, pages: 0, copies: 0, format: 'thermal_80',
    }));
    const service = createService(print);

    const printed = await firstValueFrom(service.printTicket(
      { id: '42', orderId: 42 } as TicketData,
      { printReceipt: true, trigger: 'automatic' },
    ));

    expect(printed).toBe(false);
    expect(print.resolveAndPrint).toHaveBeenCalledWith({
      documentType: 'pos_order', documentId: 42, trigger: 'automatic',
    });
  });

  it('manual print defaults to explicit and does not preflight the auto gate', async () => {
    const print = documentPrintMock();
    print.resolveAndPrint.and.returnValue(Promise.resolve({
      documents: 1, pages: 1, copies: 1, format: 'thermal_80',
    }));
    const service = createService(print);

    const printed = await firstValueFrom(service.printTicket(
      { id: '42', orderId: 42 } as TicketData,
      { printReceipt: true },
    ));

    expect(printed).toBe(true);
    expect(print.resolveAndPrint).toHaveBeenCalledWith({
      documentType: 'pos_order', documentId: 42, trigger: 'explicit',
    });
    expect(print.canAutoPrintDocument).not.toHaveBeenCalled();
  });
});

describe('PosTicketService — gateway batch copies', () => {
  const html = (head: string, body: string) =>
    `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

  const createBatchService = (configs: Record<number, {
    html?: string;
    copies?: number;
    width_mm?: number;
    is_roll?: boolean;
    format_type?: string;
    reason?: string;
    fail?: boolean;
  }>) => {
    const documentPrint = {
      normalizeGatewayCopies: (copies: unknown) =>
        typeof copies === 'number' && Number.isFinite(copies)
          ? Math.min(10, Math.max(1, Math.trunc(copies)))
          : 1,
      printGatewayHtml: jasmine.createSpy('printGatewayHtml').and.returnValue(Promise.resolve()),
      print: jasmine.createSpy('print').and.returnValue(Promise.resolve({ copies: 1 })),
      resolveAndPrint: jasmine.createSpy('resolveAndPrint'),
      // Una tienda sin Vendix Print: todo va al diálogo.
      sendOneOfBatch: jasmine.createSpy('sendOneOfBatch').and.resolveTo(null),
      announceDirect: jasmine.createSpy('announceDirect').and.resolveTo(false),
    };
    const gatewayClient = {
      resolveDocument: jasmine.createSpy('resolveDocument').and.callFake(
        (_type: string, id: number) => of({
          format_type: configs[id]?.format_type ?? 'pos_sale_ticket', document_id: id, engine: 'html',
          reason: configs[id]?.reason,
        }),
      ),
      renderDocument: jasmine.createSpy('renderDocument').and.callFake(
        (_type: string, id: number, _engine: string, bodyOnly: boolean) => {
          expect(bodyOnly).toBe(false);
          const config = configs[id];
          if (config?.fail) throw new Error('falló el render');
          return of({
            format_type: 'pos_sale_ticket',
            html: config?.html ?? html('<style>p{color:red}</style>', `<p>doc-${id}</p>`),
            copies: config?.copies,
            width_mm: config?.width_mm ?? 80,
            is_roll: config?.is_roll ?? true,
          });
        },
      ),
    };
    const service = Object.assign(Object.create(PosTicketService.prototype), {
      documentPrint,
      gatewayClient,
    }) as PosTicketService;
    return { service, documentPrint, gatewayClient };
  };

  it('expands each document copies contiguously under one compatible head and sends once', async () => {
    const { service, documentPrint, gatewayClient } = createBatchService({
      11: { copies: 2, html: html('<style>p{color:red}</style>', '<p>A</p>') },
      22: { copies: 3, html: html('<style>p{color:red}</style>', '<p>B</p>') },
    });
    const result = await service.printTicketsBatch([
      { id: '11', orderId: 11 } as TicketData,
      { id: '22', orderId: 22 } as TicketData,
    ]);

    expect(result).toEqual({
      rendered: 2, pages: 5, groups: 1, groupFormats: ['pos_sale_ticket'], failedOrderIds: [],
      failedWithoutIdCount: 0,
    });
    expect(gatewayClient.renderDocument).toHaveBeenCalledTimes(2);
    expect(documentPrint.printGatewayHtml).toHaveBeenCalledTimes(1);
    const assembled = documentPrint.printGatewayHtml.calls.argsFor(0)[0] as string;
    expect(assembled.match(/<head>/g)?.length).toBe(1);
    expect(assembled.match(/<p>A<\/p>/g)?.length).toBe(2);
    expect(assembled.match(/<p>B<\/p>/g)?.length).toBe(3);
    expect(Array.from(assembled.matchAll(/<p>([AB])<\/p>/g), (match) => match[1]))
      .toEqual(['A', 'A', 'B', 'B', 'B']);
    expect(documentPrint.print).not.toHaveBeenCalled();
  });

  it('con Vendix Print cada orden va directo y solo el resto abre el diálogo', async () => {
    const { service, documentPrint, gatewayClient } = createBatchService({
      11: {}, 22: { format_type: 'pos_electronic_invoice' }, 33: {},
    });
    documentPrint.sendOneOfBatch.and.callFake((format: string, id: number) =>
      Promise.resolve(
        format === 'pos_sale_ticket'
          ? { jobs: [{ id, copies: 2 }], browserDocuments: [], announced: false }
          : null,
      ),
    );
    const result = await service.printTicketsBatch(
      [11, 22, 33].map((id) => ({ id: `${id}`, orderId: id }) as TicketData),
    );
    expect(result).toEqual(jasmine.objectContaining({
      rendered: 3, direct: 2, pages: 5, groups: 1, failedOrderIds: [],
    }));
    expect(gatewayClient.renderDocument).toHaveBeenCalledTimes(1);
    expect(documentPrint.printGatewayHtml).toHaveBeenCalledTimes(1);
    expect(documentPrint.announceDirect).toHaveBeenCalledTimes(1);
  });

  it('el tiquete directo lleva «factura en proceso» igual que al imprimirlo solo', async () => {
    const { service, documentPrint } = createBatchService({ 11: { reason: 'fe_pending_emission' }, 22: {} });
    documentPrint.sendOneOfBatch.and.callFake((_format: string, id: number) =>
      Promise.resolve({ jobs: [{ id, copies: 1 }], browserDocuments: [], announced: false }),
    );
    await service.printTicketsBatch([11, 22].map((id) => ({ id: `${id}`, orderId: id }) as TicketData));
    expect(documentPrint.sendOneOfBatch.calls.allArgs()).toEqual([
      ['pos_sale_ticket', 11, ['fe_pending']],
      ['pos_sale_ticket', 22, []],
    ]);
  });

  describe('Vendix Print sin respuesta', () => {
    const tickets = (...ids: number[]) =>
      ids.map((id) => ({ id: `POS-${id}`, orderId: id }) as TicketData);
    const direct = (id: number) => ({ jobs: [{ id, copies: 1 }], browserDocuments: [], announced: false });

    it('nombra la orden dudosa, no la cuenta como fallida y sigue con las demás', async () => {
      const { service, documentPrint } = createBatchService({});
      documentPrint.sendOneOfBatch.and.callFake((_format: string, id: number) =>
        id === 22 ? Promise.reject(new PrintUnansweredError()) : Promise.resolve(direct(id)),
      );
      const result = await service.printTicketsBatch(tickets(11, 22, 33));
      expect(result).toEqual(jasmine.objectContaining({ rendered: 2, direct: 2, failedOrderIds: [] }));
      expect(result.unansweredMessage).toContain('la orden POS-22. Mira la impresora');
      expect(result.failureMessage).toBeUndefined();
      expect(documentPrint.printGatewayHtml).not.toHaveBeenCalled();
    });

    it('tras dos seguidas deja de insistir y nunca dice que no se envió nada', async () => {
      const { service, documentPrint } = createBatchService({});
      documentPrint.sendOneOfBatch.and.callFake(() => Promise.reject(new PrintUnansweredError()));
      const error = await service.printTicketsBatch(tickets(11, 22, 33, 44)).catch((e: Error) => e);
      expect(error).toBeInstanceOf(TicketBatchPrintError);
      const { message } = error as Error;
      expect(message).toContain('las órdenes POS-11, POS-22. Mira la impresora');
      expect(message).toContain('2 órdenes no se enviaron porque Vendix Print dejó de responder.');
      expect(message).not.toContain('no se envió nada');
      expect(documentPrint.sendOneOfBatch).toHaveBeenCalledTimes(2);
    });

    it('con una sola orden también pide mirar la impresora', async () => {
      const { service, documentPrint } = createBatchService({});
      documentPrint.resolveAndPrint.and.callFake(() => Promise.reject(new PrintUnansweredError()));
      await expectAsync(service.printTicketsBatch(tickets(11))).toBeRejectedWithError(
        TicketBatchPrintError,
        /la orden POS-11\. Mira la impresora/,
      );
    });

    it('con una sola orden directa no habla del diálogo', async () => {
      const { service, documentPrint } = createBatchService({});
      documentPrint.resolveAndPrint.and.resolveTo({ pages: 1, direct: true });
      expect((await service.printTicketsBatch(tickets(11))).direct).toBe(1);
    });

    it('al salir de la pantalla dice cuántas ya se enviaron y revisa el equipo', async () => {
      const { service, documentPrint } = createBatchService({});
      const controller = new AbortController();
      documentPrint.sendOneOfBatch.and.callFake((_format: string, id: number) => {
        controller.abort();
        return Promise.resolve(direct(id));
      });
      const error = await service
        .printTicketsBatch(tickets(11, 22, 33), { signal: controller.signal })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TicketBatchPrintCancelledError);
      expect((error as TicketBatchPrintCancelledError).notice).toContain('1 de 3 órdenes ya se enviaron');
      expect(documentPrint.announceDirect).toHaveBeenCalledTimes(1);
      expect(documentPrint.sendOneOfBatch).toHaveBeenCalledTimes(1);
    });
  });

  for (const [caso, otra] of [['una tanda', undefined], ['dos tandas', '<style>.otro{}</style>']] as const) {
    it(`si sale de la pantalla con el cuadro del resto abierto (${caso}), dice cuántas ya se enviaron`, async () => {
      const { service, documentPrint } = createBatchService({
        22: {}, 33: otra ? { html: html(otra, '<p>otra</p>') } : {},
      });
      const controller = new AbortController();
      documentPrint.sendOneOfBatch.and.callFake((_format: string, id: number) =>
        Promise.resolve(id === 11 ? { jobs: [{ id, copies: 1 }], browserDocuments: [], announced: false } : null),
      );
      documentPrint.printGatewayHtml.and.callFake(async () => controller.abort());
      const error = await service
        .printTicketsBatch([11, 22, 33].map((id) => ({ id: `${id}`, orderId: id }) as TicketData), {
          signal: controller.signal,
        })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TicketBatchPrintCancelledError);
      expect((error as TicketBatchPrintCancelledError).notice).toContain('1 de 3 órdenes ya se enviaron');
      expect(documentPrint.printGatewayHtml).toHaveBeenCalledTimes(1);
    });
  }

  it('normalizes missing/zero copy metadata to one copy', async () => {
    const { service, documentPrint } = createBatchService({
      11: { copies: 0 },
      22: {},
    });
    const result = await service.printTicketsBatch([
      { id: '11', orderId: 11 } as TicketData,
      { id: '22', orderId: 22 } as TicketData,
    ]);

    expect(result.pages).toBe(2);
    const assembled = documentPrint.printGatewayHtml.calls.argsFor(0)[0] as string;
    expect(assembled.match(/<p>doc-11<\/p>/g)?.length).toBe(1);
    expect(assembled.match(/<p>doc-22<\/p>/g)?.length).toBe(1);
  });

  it('splits incompatible heads/paper into one document per group, in first-appearance order', async () => {
    const ticketHead = '<style>.ticket{}</style>';
    const invoiceHead = '<style>.invoice{}</style>';
    const { service, documentPrint } = createBatchService({
      11: { html: html(ticketHead, '<p>T11</p>'), format_type: 'pos_sale_ticket' },
      22: {
        html: html(invoiceHead, '<p>F22</p>'), copies: 2,
        format_type: 'pos_electronic_invoice',
      },
      33: { html: html(ticketHead, '<p>T33</p>'), format_type: 'pos_sale_ticket' },
      44: {
        html: html(invoiceHead, '<p>F44</p>'),
        format_type: 'pos_electronic_invoice',
      },
    });
    const result = await service.printTicketsBatch([11, 22, 33, 44].map(
      (id) => ({ id: String(id), orderId: id }) as TicketData,
    ));

    expect(result).toEqual({
      rendered: 4,
      pages: 5,
      groups: 2,
      groupFormats: ['pos_sale_ticket', 'pos_electronic_invoice'],
      failedOrderIds: [],
      failedWithoutIdCount: 0,
    });
    expect(documentPrint.printGatewayHtml).toHaveBeenCalledTimes(2);
    const [first, second] = documentPrint.printGatewayHtml.calls.allArgs()
      .map((args) => args[0] as string);
    expect(first).toContain(ticketHead);
    expect(first).not.toContain(invoiceHead);
    expect(Array.from(first.matchAll(/<p>(\w+)<\/p>/g), (m) => m[1])).toEqual(['T11', 'T33']);
    expect(second).toContain(invoiceHead);
    expect(Array.from(second.matchAll(/<p>(\w+)<\/p>/g), (m) => m[1])).toEqual(['F22', 'F22', 'F44']);
  });

  it('groups by paper even when the head is identical', async () => {
    const { service, documentPrint } = createBatchService({
      11: { width_mm: 80 },
      22: { width_mm: 58 },
      33: { width_mm: 80, is_roll: false },
    });
    const result = await service.printTicketsBatch([11, 22, 33].map(
      (id) => ({ id: String(id), orderId: id }) as TicketData,
    ));

    expect(result.groups).toBe(3);
    expect(documentPrint.printGatewayHtml).toHaveBeenCalledTimes(3);
  });

  it('keeps printing the remaining groups when one group fails to print', async () => {
    spyOn(console, 'warn');
    const { service, documentPrint } = createBatchService({
      11: { html: html('<style>.a{}</style>', '<p>A</p>') },
      22: { html: html('<style>.b{}</style>', '<p>B</p>'), copies: 3 },
      33: { html: html('<style>.a{}</style>', '<p>C</p>') },
    });
    documentPrint.printGatewayHtml.and.callFake((doc: string) =>
      doc.includes('.a{}') ? Promise.reject(new Error('iframe muerto')) : Promise.resolve(),
    );
    const result = await service.printTicketsBatch([11, 22, 33].map(
      (id) => ({ id: String(id), orderId: id }) as TicketData,
    ));

    expect(documentPrint.printGatewayHtml).toHaveBeenCalledTimes(2);
    expect(result.rendered).toBe(1);
    expect(result.pages).toBe(3);
    expect(result.groups).toBe(1);
    expect(result.failedOrderIds).toEqual([11, 33]);
    expect(result.failureMessage).toBe('Una de las tandas no se pudo enviar a la impresora.');
  });

  it('rejects with a domain error when no group reaches the printer', async () => {
    spyOn(console, 'warn');
    const { service, documentPrint } = createBatchService({ 11: {}, 22: {} });
    documentPrint.printGatewayHtml.and.returnValue(Promise.reject(new TypeError('boom')));

    await expectAsync(service.printTicketsBatch([
      { id: '11', orderId: 11 } as TicketData,
      { id: '22', orderId: 22 } as TicketData,
    ])).toBeRejectedWithError(
      TicketBatchPrintError,
      'No se pudo enviar el documento a la impresora. Vuelve a intentarlo.',
    );
  });

  it('names the number of groups when none of several groups reaches the printer', async () => {
    spyOn(console, 'warn');
    const { service, documentPrint } = createBatchService({
      11: { width_mm: 80 },
      22: { width_mm: 58 },
    });
    documentPrint.printGatewayHtml.and.returnValue(Promise.reject(new Error('sin documento')));

    await expectAsync(service.printTicketsBatch([
      { id: '11', orderId: 11 } as TicketData,
      { id: '22', orderId: 22 } as TicketData,
    ])).toBeRejectedWithError(
      TicketBatchPrintError,
      'No se pudo enviar ninguna de las 2 tandas a la impresora. Vuelve a intentarlo.',
    );
  });

  it('counts failed tickets without an order id apart from failedOrderIds', async () => {
    spyOn(console, 'warn');
    const { service } = createBatchService({ 11: {} });
    const result = await service.printTicketsBatch([
      { id: '11', orderId: 11 } as TicketData,
      { id: 'sin-id' } as TicketData,
    ]);

    expect(result.rendered).toBe(1);
    expect(result.failedOrderIds).toEqual([]);
    expect(result.failedWithoutIdCount).toBe(1);
    expect(result.failureMessage).toBe('1 orden no se pudo preparar para imprimir.');
  });

  it('returns the full result shape on the single-order path (no group formats)', async () => {
    const { service, documentPrint, gatewayClient } = createBatchService({});
    documentPrint.resolveAndPrint.and.returnValue(Promise.resolve({ pages: 2 }));

    const result = await service.printTicketsBatch([{ id: '11', orderId: 11 } as TicketData]);

    expect(result).toEqual({
      rendered: 1,
      pages: 2,
      groups: 1,
      groupFormats: [],
      failedOrderIds: [],
      failedWithoutIdCount: 0,
    });
    expect(documentPrint.resolveAndPrint).toHaveBeenCalledOnceWith({
      documentType: 'pos_order',
      documentId: 11,
      quiet: true,
    });
    expect(gatewayClient.renderDocument).not.toHaveBeenCalled();
  });

  it('stops before the next group once cancelled while a dialog is open', async () => {
    const { service, documentPrint } = createBatchService({
      11: { width_mm: 80 },
      22: { width_mm: 58 },
    });
    const controller = new AbortController();
    documentPrint.printGatewayHtml.and.callFake(async () => {
      // El operador navega fuera con el primer diálogo abierto.
      controller.abort();
    });

    await expectAsync(service.printTicketsBatch(
      [11, 22].map((id) => ({ id: String(id), orderId: id }) as TicketData),
      { signal: controller.signal },
    )).toBeRejectedWith(jasmine.any(TicketBatchPrintCancelledError));
    expect(documentPrint.printGatewayHtml).toHaveBeenCalledTimes(1);
  });

  it('stops rendering and reporting progress once cancelled mid-render', async () => {
    const { service, documentPrint, gatewayClient } = createBatchService({});
    const controller = new AbortController();
    const onProgress = jasmine.createSpy('onProgress').and.callFake((done: number) => {
      if (done === 2) controller.abort();
    });

    await expectAsync(service.printTicketsBatch(
      [11, 22, 33, 44].map((id) => ({ id: String(id), orderId: id }) as TicketData),
      { signal: controller.signal, onProgress },
    )).toBeRejectedWith(jasmine.any(TicketBatchPrintCancelledError));
    expect(gatewayClient.renderDocument).toHaveBeenCalledTimes(2);
    expect(onProgress.calls.allArgs()).toEqual([[1, 4], [2, 4]]);
    expect(documentPrint.printGatewayHtml).not.toHaveBeenCalled();
  });

  it('does not start when the signal is already aborted', async () => {
    const { service, documentPrint, gatewayClient } = createBatchService({});
    const controller = new AbortController();
    controller.abort();

    await expectAsync(service.printTicketsBatch(
      [{ id: '11', orderId: 11 } as TicketData],
      { signal: controller.signal },
    )).toBeRejectedWith(jasmine.any(TicketBatchPrintCancelledError));
    expect(documentPrint.resolveAndPrint).not.toHaveBeenCalled();
    expect(gatewayClient.resolveDocument).not.toHaveBeenCalled();
  });

  it('rejects with a domain error when no order resolves', async () => {
    const { service, documentPrint } = createBatchService({
      11: { fail: true },
      22: { fail: true },
    });

    await expectAsync(service.printTicketsBatch([
      { id: '11', orderId: 11 } as TicketData,
      { id: '22', orderId: 22 } as TicketData,
    ])).toBeRejectedWithError(
      TicketBatchPrintError,
      /Ninguna de las 2 órdenes se pudo preparar para imprimir/,
    );
    expect(documentPrint.printGatewayHtml).not.toHaveBeenCalled();
  });

  it('prints successful documents and retains failed ids as a partial result', async () => {
    const warn = spyOn(console, 'warn');
    const { service, documentPrint } = createBatchService({
      11: { copies: 2 },
      22: { fail: true },
    });
    const result = await service.printTicketsBatch([
      { id: '11', orderId: 11 } as TicketData,
      { id: '22', orderId: 22 } as TicketData,
    ]);

    expect(result).toEqual({
      rendered: 1,
      pages: 2,
      groups: 1,
      groupFormats: ['pos_sale_ticket'],
      failedOrderIds: [22],
      failedWithoutIdCount: 0,
      failureMessage: '1 orden no se pudo preparar para imprimir.',
    });
    expect(documentPrint.printGatewayHtml).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });
});

describe('PosTicketService — sección Crédito legacy (QUI-979)', () => {
  const createRenderService = (): PosTicketService => {
    const service = Object.create(PosTicketService.prototype) as any;
    service.currencyService = {
      currentCurrency: () => ({ code: 'COP' }),
      loadCurrency: async () => undefined,
      loading: () => false,
      format: (n: number) => `$${Number(n || 0).toLocaleString('es-CO')}`,
    };
    service.authFacade = {
      printsVatBreakdown: () => false,
      fiscalData: () => ({}),
      userOrganization: () => null,
    };
    service.documentPrint = {
      resolveConfig: () => ({
        format: 'thermal_80',
        widthMm: 80,
        contentWidthMm: 72,
        isRoll: true,
        copies: 1,
      }),
    };
    service.storeConfig = {
      name: '',
      address: '',
      phone: '',
      email: '',
      taxId: '',
      id: 0,
      logo: '',
    };
    return service as PosTicketService;
  };

  const baseTicket = (over: any = {}): TicketData =>
    ({
      id: 'POS-0007',
      orderId: 7,
      date: new Date('2026-08-27T14:15:00.000Z'),
      items: [],
      subtotal: 100000,
      tax: 0,
      discount: 0,
      total: 100000,
      paymentMethod: 'Efectivo',
      ...over,
    }) as TicketData;

  const creditSection = {
    is_installments: true,
    total: 100000,
    paid_total: 20000,
    balance: 80000,
    installments_total: 4,
    installments_paid: 1,
    last_payment: { amount: 20000, date_formatted: '10/09/2026' },
    payments: [
      {
        date_formatted: '27/08/2026',
        amount: 20000,
        method: 'Efectivo',
        is_initial: true,
      },
    ],
    pending_installments: [
      {
        number: 2,
        state: 'partial',
        due_date_formatted: '15/10/2026',
        balance: 10000,
      },
    ],
  };

  it('sin sección: el render no menciona CRÉDITO', async () => {
    const html = await createRenderService().generateTicketHTML(baseTicket());

    expect(html).not.toContain('CRÉDITO');
    expect(html).not.toContain('Saldo pendiente');
  });

  it('con sección: pinta totales, cuotas, historial y calendario', async () => {
    const html = await createRenderService().generateTicketHTML(
      baseTicket({ credit: creditSection }),
    );

    expect(html).toContain('CRÉDITO');
    expect(html).toContain('Total del crédito:');
    expect(html).toContain('Abonado: (Cuotas 1 de 4)');
    expect(html).toContain('Saldo pendiente:');
    expect(html).toContain('Último abono:');
    expect(html).toContain('Efectivo (inicial)');
    expect(html).toContain('Cuota 2 (parcial)');
    expect(html).toContain('15/10/2026');
    // El TOTAL de la venta queda intacto.
    expect(html).toContain('TOTAL:');
  });

  it('QUI-1324: escapa las fechas del historial, del calendario y del último abono', async () => {
    const html = await createRenderService().generateTicketHTML(
      baseTicket({
        credit: {
          ...creditSection,
          last_payment: { amount: 20000, date_formatted: '<b>10/09/2026</b>' },
          payments: [{ ...creditSection.payments[0], date_formatted: '<i>27/08/2026</i>' }],
          pending_installments: [{ ...creditSection.pending_installments[0], due_date_formatted: '<u>15/10/2026</u>' }],
        },
      }),
    );

    expect(html).toContain('&lt;b&gt;10/09/2026&lt;/b&gt;');
    expect(html).toContain('&lt;i&gt;27/08/2026&lt;/i&gt;');
    expect(html).toContain('&lt;u&gt;15/10/2026&lt;/u&gt;');
    expect(html).not.toContain('<b>10/09/2026');
    expect(html).not.toContain('<i>27/08/2026');
    expect(html).not.toContain('<u>15/10/2026');
  });

  it('QUI-1441: el RNT sale debajo del NIT, escapado; sin RNT el ticket es el de siempre', async () => {
    const service = createRenderService();
    (service as any).authFacade.fiscalData = () => ({ nit: '900123456', nit_dv: '8' });
    (service as any).defaultPrinterConfig = { printHeader: true };

    const html = await service.generateTicketHTML(baseTicket({ rnt: '12345' }));
    expect(html).toMatch(/NIT 900123456-8<\/p><p[^>]*>RNT 12345<\/p>/);
    expect(await service.generateTicketHTML(baseTicket({ rnt: '<b>1' }))).toContain('RNT &lt;b&gt;1');
    const without = await service.generateTicketHTML(baseTicket());
    expect(without).not.toContain('RNT');
    expect(await service.generateTicketHTML(baseTicket({ rnt: null }))).toBe(without);
  });

  it('payload malformado: sin sección en vez de romper el papel', async () => {
    const html = await createRenderService().generateTicketHTML(
      baseTicket({ credit: { total: NaN, payments: 'x' } }),
    );

    expect(html).not.toContain('CRÉDITO');
    expect(html).toContain('TOTAL:');
  });
  // QUI-1080 — una carne de $25.000/kg pesada en gramos salía «300 | $25.000»:
  // la cantidad en g y el precio por kg sin decir ninguna de las dos unidades.
  it('QUI-1080: línea pesada en g con precio por kg dice «300 g» y «/kg»', async () => {
    const html = await createRenderService().generateTicketHTML(
      baseTicket({
        items: [
          {
            id: 1,
            name: 'Carne de res',
            quantity: 300,
            unitPrice: 25000,
            totalPrice: 7500,
            saleUnitCode: 'g',
            saleQuantity: 300,
            priceUnitCode: 'kg',
          },
        ],
      }),
    );

    expect(html).toContain('>300 g<');
    expect(html).toContain('$25.000/kg');
    expect(html).not.toContain('$25.000/g');
    expect(html).toContain('$7.500');
  });

  it('QUI-1080: sin priceUnitCode explícito no hay sufijo (no cae a la unidad de venta)', async () => {
    const html = await createRenderService().generateTicketHTML(
      baseTicket({
        items: [
          {
            id: 1,
            name: 'Carne de res',
            quantity: 300,
            unitPrice: 25000,
            totalPrice: 7500,
            saleUnitCode: 'g',
            saleQuantity: 300,
          },
        ],
      }),
    );

    expect(html).toContain('>300 g<');
    expect(html).toContain('>$25.000</td>');
    expect(html).not.toContain('/g');
  });

  it('QUI-1080 r3 (28A): 2 docenas se imprimen «2 docena», con el total de 24 piezas', async () => {
    const html = await createRenderService().generateTicketHTML(
      baseTicket({
        items: [
          {
            id: 3,
            name: 'Huevos',
            quantity: 24,
            unitPrice: 500,
            totalPrice: 12000,
            saleUnitCode: 'docena',
            saleQuantity: 2,
            priceUnitCode: 'und',
          },
        ],
      }),
    );

    expect(html).toContain('>2 docena<');
    expect(html).not.toContain('>24<');
    expect(html).toContain('$12.000');
  });

  it('QUI-1080: la línea por unidad sale igual que antes (solo el número, sin sufijo)', async () => {
    const html = await createRenderService().generateTicketHTML(
      baseTicket({
        items: [
          {
            id: 2,
            name: 'Gaseosa',
            quantity: 2,
            unitPrice: 3000,
            totalPrice: 6000,
          },
        ],
      }),
    );

    expect(html).toContain('>2</td>');
    expect(html).toContain('>$3.000</td>');
    expect(html).toContain('>$6.000</td>');
  });
});

describe('PosTicketService — S7 abono: ABONO / SALDO / ABONADA en el tiquete', () => {
  const render = async (extra: Partial<TicketData> = {}): Promise<string> => {
    const service = Object.create(PosTicketService.prototype) as any;
    service.authFacade = { printsVatBreakdown: () => false };
    service.currencyService = { format: (n: number) => `$${n}` };
    service.storeConfig = { name: 'Tienda', address: '', phone: '', email: '', taxId: '', id: 1 };
    const data = {
      id: '1',
      date: new Date('2026-12-08T12:00:00'),
      items: [],
      subtotal: 100,
      tax: 0,
      discount: 0,
      total: 1000,
      paymentMethod: 'Efectivo',
      ...extra,
    } as TicketData;
    const printer = { name: 'x', type: 'thermal', paperWidth: 80, printHeader: false, printFooter: false, printBarcode: false, copies: 1, autoPrint: false, format: 'thermal_80' };
    return service.renderTicketBody(data, printer, {});
  };

  it('prints ABONO, SALDO and the ABONADA status under the total of an abonada order', async () => {
    const html = await render({ isPartial: true, amountPaid: 400, balanceDue: 600 });
    expect(html).toContain('ABONO:');
    expect(html).toContain('$400');
    expect(html).toContain('SALDO:');
    expect(html).toContain('$600');
    expect(html).toContain('ABONADA');
    expect(html.indexOf('TOTAL:')).toBeLessThan(html.indexOf('ABONO:'));
  });

  it('muestra el envío para que subtotal y total sumen; sin envío no hay renglón', async () => {
    const html = await render({ subtotal: 100000, shipping: 5000, total: 105000 });
    expect(html).toMatch(/Envío:<\/td>\s*<td[^>]*>\$5000</);
    expect(html.indexOf('Subtotal:')).toBeLessThan(html.indexOf('Envío:'));
    expect(html.indexOf('Envío:')).toBeLessThan(html.indexOf('TOTAL:'));
    expect(await render({ shipping: 0 })).not.toContain('Envío:');
    expect(await render()).not.toContain('Envío:');
  });

  it('prints the identical ticket (no ABONO/SALDO/ABONADA) when the paid fields are absent', async () => {
    const html = await render();
    expect(html).not.toContain('ABONO:');
    expect(html).not.toContain('SALDO:');
    expect(html).not.toContain('ABONADA');
    expect(html).toContain('TOTAL:');
  });
});

/**
 * QUI-1324 — «Imprimir ticket» de POS, mesa y detalle de la orden.
 */
describe('PosTicketService — Imprimir ticket (QUI-1324)', () => {
  it('orden guardada: pasa por resolveAndPrint de pos_order con el rótulo de pre-cuenta habilitado', async () => {
    const service = Object.create(PosTicketService.prototype) as any;
    const result = { documents: 1, pages: 1, copies: 1, format: 'pos_sale_ticket' };
    service.documentPrint = { resolveAndPrint: jasmine.createSpy('resolveAndPrint').and.resolveTo(result) };

    await expectAsync(service.printOrderTicket(4312)).toBeResolvedTo(result);

    expect(service.documentPrint.resolveAndPrint).toHaveBeenCalledOnceWith({
      documentType: 'pos_order',
      documentId: 4312,
      trigger: 'explicit',
      markPreBill: true,
    });
  });

  it('orden guardada: el error del gateway sube al llamador', async () => {
    const service = Object.create(PosTicketService.prototype) as any;
    service.documentPrint = { resolveAndPrint: jasmine.createSpy().and.rejectWith(new Error('gateway caído')) };
    await expectAsync(service.printOrderTicket(1)).toBeRejectedWithError('gateway caído');
  });

  describe('carrito sin orden: tiquete POS «Pre-cuenta»', () => {
    const createService = () => {
      const service = Object.create(PosTicketService.prototype) as any;
      service.currencyService = {
        currentCurrency: () => ({ code: 'COP' }),
        loadCurrency: async () => undefined,
        loading: () => false,
        format: (n: number) => `$${n}`,
      };
      service.authFacade = { printsVatBreakdown: () => false, fiscalData: () => ({}), userOrganization: () => null };
      service.documentPrint = {
        resolveConfig: () => ({ format: 'thermal_80', widthMm: 80, contentWidthMm: 72, isRoll: true, copies: 2 }),
        print: jasmine.createSpy('print').and.resolveTo({ documents: 1, pages: 2, copies: 2, format: 'thermal_80' }),
        resolveAndPrint: jasmine.createSpy('resolveAndPrint'),
      };
      service.storeConfig = { name: 'Tienda', address: '', phone: '', email: '', taxId: '', id: 1 };
      return service;
    };

    const cartTicket = (over: Partial<TicketData> = {}): TicketData => ({
      id: '',
      date: new Date('2026-12-19T20:00:00'),
      items: [
        {
          id: 'a', name: 'Hamburguesa', sku: '', quantity: 2, unitPrice: 25000, totalPrice: 50000,
          addons: ['Sin cebolla', 'Queso extra · doble'],
        },
      ],
      subtotal: 50000,
      tax: 0,
      discount: 0,
      total: 50000,
      paymentMethod: '',
      cashier: 'Ana Pérez',
      customer: { name: 'Consumidor Final' },
      ...over,
    });

    const printedBody = async (ticket: TicketData): Promise<{ body: string; request: any; service: any }> => {
      const service = createService();
      await service.printPreBillTicket(ticket);
      const request = service.documentPrint.print.calls.mostRecent().args[0];
      return { body: String(request.body), request, service };
    };

    it('va al papel del tiquete POS con sus copias, sin llamar al backend', async () => {
      const { request, service } = await printedBody(cartTicket());
      expect(request.document).toBe('pos_ticket');
      expect(request.overrides).toEqual({ copies: 2 });
      expect(service.documentPrint.resolveAndPrint).not.toHaveBeenCalled();
    });

    it('lleva «Pre-cuenta» pequeño y no imprime método de pago ni número de ticket', async () => {
      const { body } = await printedBody(cartTicket());
      expect(body).toContain('class="vx-pre-bill-notice"');
      expect(body).toContain('>Pre-cuenta<');
      expect(body).not.toContain('Método de pago');
      expect(body).not.toContain('<strong>Ticket:</strong>');
      expect(body).toContain('Ana Pérez');
      expect(body).toContain('TOTAL:');
      expect(body).toContain('$50000');
    });

    it('imprime las adiciones bajo su producto, escapadas', async () => {
      const { body } = await printedBody(
        cartTicket({
          items: [{ id: 'a', name: 'Perro', sku: '', quantity: 1, unitPrice: 9000, totalPrice: 9000, addons: ['<b>Salsa</b>'] }],
        }),
      );
      expect(body).toContain('+ &lt;b&gt;Salsa&lt;/b&gt;');
      expect(body).not.toContain('<b>Salsa</b>');
    });

    it('mantiene la propina sugerida y el total con propina bajo el TOTAL', async () => {
      const { body } = await printedBody(
        cartTicket({ suggestedTip: { label: 'Propina sugerida (10%)', amount: 5000 } }),
      );
      expect(body).toContain('Propina sugerida (10%):');
      expect(body).toContain('$5000');
      expect(body).toContain('Total con propina:');
      expect(body).toContain('$55000');
      expect(body.indexOf('TOTAL:')).toBeLessThan(body.indexOf('Propina sugerida'));
    });

    it('imprime la retención antes del TOTAL neto', async () => {
      const { body } = await printedBody(cartTicket({ withholding: 1250, total: 48750 }));
      expect(body).toContain('Retención:');
      expect(body).toContain('-$1250');
      expect(body).toContain('$48750');
      expect(body.indexOf('Retención:')).toBeLessThan(body.indexOf('TOTAL:'));
    });

    // Revisión c1 — un cliente registrado en la tienda online controla su
    // nombre y su documento: el tiquete sale en un iframe del mismo origen.
    it('escapa el nombre, el documento y la dirección del cliente', async () => {
      const payload = '<img src=x onerror=alert(1)>';
      const { body } = await printedBody(
        cartTicket({ customer: { name: payload, taxId: payload, shippingAddress: payload } }),
      );
      expect(body).toContain('<strong>Cliente:</strong> &lt;img src=x onerror=alert(1)&gt;');
      expect(body).toContain('<strong>Cédula:</strong> &lt;img');
      expect(body).toContain('<strong>Dirección de entrega:</strong> &lt;img');
      expect(body).not.toContain('<img src=x');
    });

    it('escapa el alias del cliente sin perder el distintivo «Consumidor Final»', async () => {
      const { body } = await printedBody(
        cartTicket({ customer: { customerAlias: '<b>Mesa 5</b>', name: '' } }),
      );
      expect(body).toContain('<strong>Cliente:</strong> &lt;b&gt;Mesa 5&lt;/b&gt;');
      expect(body).not.toContain('<b>Mesa 5</b>');

      const { body: finalBody } = await printedBody(
        cartTicket({ customer: { customerAlias: 'Consumidor Final', name: '' } }),
      );
      expect(finalBody).toContain('Consumidor Final <span');
      expect(finalBody).toContain('>(Consumidor Final)</span>');
    });

    it('escapa la descripción del ítem en el desglose de impuestos', async () => {
      const payload = '<img src=x onerror=alert(1)>';
      const service = createService();
      service.authFacade.printsVatBreakdown = () => true;
      await service.printPreBillTicket(
        cartTicket({
          items: [{ id: 'a', name: payload, sku: '', quantity: 1, unitPrice: 10000, totalPrice: 11900, tax: 1900 }],
          tax: 1900,
          total: 11900,
        }),
      );
      const body = String(service.documentPrint.print.calls.mostRecent().args[0].body);
      expect(body).toContain('A1. &lt;img src=x onerror=alert(1)&gt; - Imp:');
      expect(body).not.toContain('<img src=x');
    });

    it('escapa el cajero', async () => {
      const { body } = await printedBody(cartTicket({ cashier: '<script>x()</script>' }));
      expect(body).toContain('<strong>Cajero:</strong> &lt;script&gt;x()&lt;/script&gt;');
      expect(body).not.toContain('<script>');
    });

    // Revisión c2 — la unidad de venta, la del precio y la del peso también
    // son texto interpolado en la columna de cantidad y en el precio.
    it('escapa la unidad de venta, la unidad del precio y la unidad del peso', async () => {
      const { body } = await printedBody(
        cartTicket({
          items: [
            {
              id: 'u', name: 'Queso', sku: '', quantity: 1, unitPrice: 25000, totalPrice: 7500,
              saleUnitCode: '<b>g</b>', saleQuantity: 300, priceUnitCode: '<i>kg</i>',
            },
            {
              id: 'w', name: 'Carne', sku: '', quantity: 1, unitPrice: 20000, totalPrice: 10000,
              weight: 0.5, weight_unit: '<u>lb</u>',
            } as unknown as TicketData['items'][number],
          ],
        }),
      );
      expect(body).toContain('300 &lt;b&gt;g&lt;/b&gt;');
      expect(body).toContain('/&lt;i&gt;kg&lt;/i&gt;');
      expect(body).toContain('0.5 &lt;u&gt;lb&lt;/u&gt;');
      expect(body).toContain('/&lt;u&gt;lb&lt;/u&gt;');
      expect(body).not.toContain('<b>g</b>');
      expect(body).not.toContain('<i>kg</i>');
      expect(body).not.toContain('<u>lb</u>');
    });
  });

  it('escapa el número de ticket y la transacción', async () => {
    const service = Object.create(PosTicketService.prototype) as any;
    service.authFacade = { printsVatBreakdown: () => false };
    service.currencyService = { format: (n: number) => `$${n}` };
    service.storeConfig = { name: 'Tienda', address: '', phone: '', email: '', taxId: '', id: 1 };
    const printer = { name: 'x', type: 'thermal', paperWidth: 80, printHeader: false, printFooter: false, printBarcode: false, copies: 1, autoPrint: false, format: 'thermal_80' };
    const html: string = await service.renderTicketBody(
      {
        id: '<i>1</i>', transactionId: '<i>tx</i>', date: new Date(), items: [],
        subtotal: 100, tax: 0, discount: 0, total: 100, paymentMethod: 'Efectivo',
      } as TicketData,
      printer,
      {},
    );
    expect(html).toContain('<strong>Ticket:</strong> #&lt;i&gt;1&lt;/i&gt;');
    expect(html).toContain('<strong>Transacción:</strong> &lt;i&gt;tx&lt;/i&gt;');
    expect(html).not.toContain('<i>');
  });

  it('T150: en rollo ningún número se parte ni se sale y el nombre se puede leer; en carta la tabla no cambia', async () => {
    const service = Object.create(PosTicketService.prototype) as any;
    service.authFacade = { printsVatBreakdown: () => false };
    service.storeConfig = { name: 'Tienda', address: '', phone: '', email: '', taxId: '', id: 1 };
    const render = async (type: string, paperWidth: number, amount: string) => {
      service.currencyService = { format: () => amount };
      const host = document.createElement('div');
      host.style.width = `${paperWidth}mm`;
      host.innerHTML = await service.renderTicketBody(
        {
          id: 'POS-1', date: new Date(), subtotal: 1, tax: 0, discount: 0, total: 1, paymentMethod: 'Efectivo',
          items: [{ name: 'Churrasco de cerdo con papas', quantity: 1, unitPrice: 1, totalPrice: 1 }],
          refunds: {
            lines: [{ order_item_id: 1, product_name: 'Churrasco', refunded_qty: 1, refunded_amount: 1 }],
            refunded_total: 1, net_total: 0,
          },
        } as unknown as TicketData,
        { type, paperWidth },
        {},
      );
      document.body.appendChild(host);
      return host;
    };
    // Ancho imprimible, monto, letra esperada (null = solo que baje) y mínimo para el nombre.
    const cases: Array<[number, string, string | null, number]> = [
      [48, '$26.000', '11px', 54],
      [48, '$9.999.999', null, 54],
      [48, '$99.999.999', null, 54],
      [48, '$1.234.567,89', null, 34],
      [72, '$9.999.999', '11px', 80],
      [72, '$1.234.567,89', null, 80],
    ];
    for (const [width, amount, font, minName] of cases) {
      const host = await render('thermal', width, amount);
      const label = `${width} mm ${amount}`;
      const table = host.querySelector('table')!;
      const [name, ...numbers] = Array.from(table.querySelectorAll<HTMLElement>('tr:first-child td'));
      for (const cell of numbers) {
        const range = document.createRange();
        range.selectNodeContents(cell);
        expect(range.getClientRects().length).withContext(label).toBe(1);
      }
      expect(name.offsetWidth).withContext(label).toBeGreaterThanOrEqual(minName);
      if (font) expect(table.style.fontSize).withContext(label).toBe(font);
      else expect(parseFloat(table.style.fontSize)).withContext(label).toBeLessThan(11);
      for (const each of Array.from(host.querySelectorAll('table'))) {
        expect(each.getBoundingClientRect().width)
          .withContext(label)
          .toBeLessThanOrEqual(host.getBoundingClientRect().width + 0.5);
      }
      host.remove();
    }
    // Ni con la letra mínima cabe: se parte como antes, pero no se pierde nada.
    const extreme = await render('thermal', 48, '$1.234.567.890.123,45');
    expect(extreme.querySelector('table')!.getBoundingClientRect().width)
      .toBeLessThanOrEqual(extreme.getBoundingClientRect().width + 0.5);
    extreme.remove();
    const sheet = await render('standard', 185, '$9.999.999');
    expect(sheet.innerHTML).toContain('table-layout: fixed; font-size: 11px');
    expect(sheet.innerHTML).not.toContain('overflow-wrap: normal');
    sheet.remove();
  });

  it('no regresión: un tiquete normal sigue con número, método de pago y sin «Pre-cuenta»', async () => {
    const service = Object.create(PosTicketService.prototype) as any;
    service.authFacade = { printsVatBreakdown: () => false };
    service.currencyService = { format: (n: number) => `$${n}` };
    service.storeConfig = { name: 'Tienda', address: '', phone: '', email: '', taxId: '', id: 1 };
    const printer = { name: 'x', type: 'thermal', paperWidth: 80, printHeader: false, printFooter: false, printBarcode: false, copies: 1, autoPrint: false, format: 'thermal_80' };
    const html: string = await service.renderTicketBody(
      { id: 'POS-1', date: new Date(), items: [], subtotal: 100, tax: 0, discount: 0, total: 100, paymentMethod: 'Efectivo' } as TicketData,
      printer,
      {},
    );
    expect(html).toContain('<strong>Ticket:</strong> #POS-1');
    expect(html).toContain('Método de pago:</strong> Efectivo');
    expect(html).not.toContain('Pre-cuenta');
    expect(html).not.toContain('Propina sugerida');
    expect(html).not.toContain('Retención:');
  });

  // QUI-1324 c3 — la pre-cuenta todavía no es una compra: sin despedida.
  describe('pie del tiquete', () => {
    const renderWithFooter = async (over: Partial<TicketData>): Promise<string> => {
      const service = Object.create(PosTicketService.prototype) as any;
      service.authFacade = { printsVatBreakdown: () => false };
      service.currencyService = { format: (n: number) => `$${n}` };
      service.storeConfig = { name: 'Tienda', address: '', phone: '', email: '', taxId: '', id: 1 };
      const printer = { name: 'x', type: 'thermal', paperWidth: 80, printHeader: false, printFooter: true, printBarcode: false, copies: 1, autoPrint: false, format: 'thermal_80' };
      return service.renderTicketBody(
        { id: 'POS-1', date: new Date(), items: [], subtotal: 100, tax: 0, discount: 0, total: 100, paymentMethod: 'Efectivo', ...over } as TicketData,
        printer,
        {},
      );
    };

    it('la pre-cuenta no dice «¡Gracias por su compra!» y conserva el aviso de que no es factura', async () => {
      const html = await renderWithFooter({ id: '', paymentMethod: '', preBill: true });
      expect(html).toContain('>Pre-cuenta<');
      expect(html).toContain('Este documento no es una factura electrónica');
      expect(html).not.toContain('¡Gracias por su compra!');
      expect(html).not.toContain('Vuelva pronto');
    });

    it('no regresión: el tiquete de una venta sigue despidiéndose', async () => {
      const html = await renderWithFooter({});
      expect(html).toContain('Este documento no es una factura electrónica');
      expect(html).toContain('¡Gracias por su compra!');
      expect(html).toContain('Vuelva pronto');
    });
  });
});
