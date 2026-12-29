import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { buildVendixPrint, inStore } from '../../../testing/vendix-print.fixture';
import { ErrorCodes } from '../../../common/errors';
import { sheetPageOf, supportsSheets } from './utils/print-paper.util';
import { VendixPrintController } from './vendix-print.controller';
import { isSafeLocalSheet } from './utils/print-sheet.util';

/**
 * Como dueño de una tienda con impresora de hojas, quiero que cotizaciones,
 * facturas y remisiones salgan directo por esa impresora, para no ver el cuadro
 * de impresión del navegador.
 */
const STORE = 1;
const LETTER = '@page { size: 215.9mm 279.4mm; margin: 18mm 18mm 18mm 18mm; }';
const sheetOf = (css: string, body = '<table><thead></thead></table>') =>
  `<html><head><style>${css}</style></head><body>${body}</body></html>`;

describe('Vendix Print — hojas carta y media carta', () => {
  let t: ReturnType<typeof buildVendixPrint>;
  let agent: any;
  let sheets: any;
  let roll: any;

  beforeEach(() => {
    t = buildVendixPrint();
    const linked = t.linkAgent(STORE, 'Oficina', 'Caja');
    agent = linked.agent;
    agent.app_version = '1.1.0';
    [sheets, roll] = linked.printers;
    sheets.paper_width_mm = 216;
    for (const format of ['quotation', 'purchase_order', 'fiscal_electronic_invoice', 'dispatch_route', 'dispatch_note']) {
      t.papers[format] = 'sheet';
    }
    const real = t.render.getMockImplementation()!;
    t.render.mockImplementation(async (...args) => {
      const sheet = await real(...args);
      return t.papers[args[1]] === 'sheet'
        ? { ...sheet, html: sheetOf(LETTER), width_mm: 215.9, is_roll: false }
        : sheet;
    });
    t.db.add('quotations', { id: 5, store_id: STORE, quotation_number: 'COT-5' });
    t.db.add('purchase_orders', { id: 6, store_id: STORE, order_number: 'OC-6' });
    t.db.add('dispatch_routes', { id: 7, store_id: STORE, route_number: 'RUT-7' });
    t.db.add('invoices', { id: 8, store_id: STORE, order_id: null, invoice_number: 'FE-8' });
    t.db.add('dispatch_notes', { id: 9, store_id: STORE, dispatch_number: 'REM-9' });
  });

  const rejects = (run: Promise<unknown>, code: string) =>
    expect(run).rejects.toMatchObject({ errorCode: code });
  const store = <T>(run: () => Promise<T>, permissions?: string[]) =>
    inStore(STORE, run, undefined, permissions);
  const print = (format_type: any, document_id: string) =>
    store(() => t.jobs.enqueue({ format_type, document_id, trigger: 'manual', request_id: randomUUID() }));
  const claim = async () => (await store(() => t.agentJobs.claim(agent.id))) as any[];

  it('cada documento de hoja sale por su impresora, con el tamaño y los márgenes de la plantilla', async () => {
    const documents = [
      ['quotation', '5', 'Cotización COT-5'],
      ['purchase_order', '6', 'Orden de compra OC-6'],
      ['dispatch_route', '7', 'Guía de ruta RUT-7'],
      ['fiscal_electronic_invoice', '8', 'Factura FE-8'],
      ['dispatch_note', '9', 'Remisión REM-9'],
    ];
    for (const [format, id, title] of documents) {
      t.route(STORE, format, sheets);
      const { jobs, browser_documents } = await print(format, id);
      expect(browser_documents).toEqual([]);
      expect(jobs.map((j) => j.title)).toEqual([title]);
    }
    const [job] = await claim();
    expect(job).toMatchObject({
      paper_width_mm: 216,
      page: { width_mm: 215.9, height_mm: 279.4, margins: { top: 18, right: 18, bottom: 18, left: 18 } },
    });
    expect(job.layout).not.toHaveProperty('page');
    // El reparto en páginas: encabezado repetido y renglones enteros.
    expect(job.html).toContain('thead{display:table-header-group');
    expect(job.html).toContain('tr,img');
  });

  it('un documento de otra tienda no se imprime', async () => {
    for (const [table, format] of [
      ['quotations', 'quotation'], ['purchase_orders', 'purchase_order'], ['dispatch_routes', 'dispatch_route'],
    ]) {
      t.route(STORE, format, sheets);
      t.db.add(table, { id: 99, store_id: 2 });
      await expect(print(format, '99')).rejects.toMatchObject({
        errorCode: ErrorCodes.PRINT_DOCUMENT_NOT_FOUND_001.code,
      });
    }
    expect(t.db.rows('print_jobs')).toEqual([]);
  });

  it('sin impresora asignada, o si la plantilla cambió de papel, el navegador', async () => {
    expect(await print('quotation', '5')).toEqual({ jobs: [], browser_documents: ['5'] });
    t.route(STORE, 'dispatch_note', sheets);
    t.route(STORE, 'quotation', roll);
    t.papers.dispatch_note = 'roll';
    expect(await print('dispatch_note', '9')).toEqual({ jobs: [], browser_documents: ['9'] });
    expect(await print('quotation', '5')).toEqual({ jobs: [], browser_documents: ['5'] });
    expect(t.db.rows('print_jobs')).toEqual([]);
  });

  describe('asignar', () => {
    const save = (format_type: any, printer: any) =>
      store(() => t.routes.save({ format_type, printer_id: printer.id }));

    it('una de rollo no sirve para un documento de hoja, ni al contrario', async () => {
      const mismatch = ErrorCodes.VENDIX_PRINT_PAPER_MISMATCH_001.code;
      await rejects(save('quotation', roll), mismatch);
      await rejects(save('withholding_practiced', roll), mismatch);
      await rejects(save('pos_sale_ticket', sheets), mismatch);
      await rejects(save('kitchen_ticket', sheets), mismatch);
      expect(t.db.rows('print_routes')).toEqual([]);
      await save('quotation', sheets);
      await save('withholding_practiced', sheets);
      await save('pos_sale_ticket', roll);
      expect(t.db.rows('print_routes')).toHaveLength(3);
    });

    it('la remisión sigue el papel de su plantilla, y la pantalla lo sabe', async () => {
      const papers = async () => (await store(() => t.routes.scopes())).papers;
      expect(await papers()).toMatchObject({
        dispatch_note: 'sheet', quotation: 'sheet', withholding_suffered: 'sheet',
        pos_sale_ticket: 'roll', kitchen_ticket: 'roll', dispatch_ticket: 'roll',
      });
      t.papers.dispatch_note = 'roll';
      expect((await papers()).dispatch_note).toBe('roll');
      await save('dispatch_note', roll);
    });
  });

  describe('marcar una impresora como de hojas', () => {
    const paper = (printer: any, paper_width_mm: number) =>
      store(() => t.agents.updatePrinter(printer.id, { paper_width_mm }));

    it('la regla de un área borrada, que nadie ve, no lo impide; la de una que existe, sí', async () => {
      t.route(STORE, 'kitchen_ticket', roll, { kds_id: 77 });
      await paper(roll, 216);
      expect(roll.paper_width_mm).toBe(216);
      roll.paper_width_mm = 80;
      t.db.add('kds', { id: 77, store_id: STORE, name: 'Parrilla', is_active: true });
      await expect(paper(roll, 216)).rejects.toBeDefined();
      expect(roll.paper_width_mm).toBe(80);
    });

    it('pide que esté en Windows y que su equipo tenga la versión que las imprime', async () => {
      const unsupported = ErrorCodes.VENDIX_PRINT_SHEETS_UNSUPPORTED_001.code;
      agent.app_version = '1.0.0';
      await rejects(paper(roll, 216), unsupported);
      agent.app_version = '1.1.0';
      roll.connection = 'network';
      await rejects(paper(roll, 216), unsupported);
      roll.connection = 'windows';
      expect(await paper(roll, 216)).toMatchObject({ paper_width_mm: 216 });
    });

    it('con documentos de otro papel asignados, primero hay que moverlos', async () => {
      t.route(STORE, 'pos_sale_ticket', roll);
      t.route(STORE, 'quotation', sheets);
      const inUse = ErrorCodes.VENDIX_PRINT_PAPER_IN_USE_001.code;
      await rejects(paper(roll, 216), inUse);
      await rejects(paper(sheets, 80), inUse);
      // De un rollo a otro no cambia nada.
      expect(await paper(roll, 58)).toMatchObject({ paper_width_mm: 58 });
    });

    it('lo que esperaba en el otro papel queda como falla visible', async () => {
      await store(() => t.jobs.printTest(roll.id, 'a'));
      await paper(roll, 216);
      expect(t.db.rows('print_jobs')[0]).toMatchObject({ status: 'failed', error_code: 'paper_changed' });
    });

    it('la lista dice el papel de cada trabajo, aunque su impresora ya tenga otro', async () => {
      t.route(STORE, 'quotation', sheets);
      await print('quotation', '5');
      t.db.rows('print_routes').length = 0;
      await paper(sheets, 80);
      await store(() => t.jobs.printTest(roll.id, 'a'));
      const { data } = await store(() => t.jobs.list({}));
      expect(data.map((j) => [j.status, j.paper, j.printer.paper_width_mm])).toEqual([
        ['pending', 'roll', 80],
        ['failed', 'sheet', 80],
      ]);
      expect(data[0]).not.toHaveProperty('content_meta');
    });
  });

  describe('si falla', () => {
    const failed = async () => {
      t.route(STORE, 'quotation', sheets);
      const { jobs } = await print('quotation', '5');
      const [job] = await claim();
      await store(() => t.agentJobs.start(agent.id, job.id, job.claim_id));
      await store(() =>
        t.agentJobs.result(agent.id, job.id, { claim_id: job.claim_id, result: 'failed' } as any),
      );
      return jobs[0].id;
    };

    it('se puede imprimir desde el navegador y deja de salir por la impresora', async () => {
      const id = await failed();
      const { html } = await store(() => t.jobs.takeForBrowser(id, randomUUID()));
      expect(html).toContain('@page { size: 215.9mm 279.4mm');
      expect(await claim()).toEqual([]);
    });

    it('«Reintentar» repite la hoja; en una impresora de rollo, no', async () => {
      const id = await failed();
      await rejects(
        store(() => t.jobs.retry(id, roll.id)),
        ErrorCodes.VENDIX_PRINT_PAPER_MISMATCH_001.code,
      );
      t.render.mockClear();
      await store(() => t.jobs.retry(id));
      expect(t.render).not.toHaveBeenCalled();
      expect((await claim())[0].page.height_mm).toBe(279.4);
    });

    it('un ticket tampoco pasa a la de hojas; la hoja de prueba se arma para la otra', async () => {
      t.db.add('orders', { id: 50, store_id: STORE, order_number: 'ORD-50' });
      t.route(STORE, 'pos_sale_ticket', roll);
      const { jobs } = await print('pos_sale_ticket', '50');
      await rejects(
        store(() => t.jobs.retry(jobs[0].id, sheets.id)),
        ErrorCodes.VENDIX_PRINT_PAPER_MISMATCH_001.code,
      );
      const test = await store(() => t.jobs.printTest(roll.id, 'a'));
      await store(() => t.jobs.retry(test.id, sheets.id));
      const claimed = (await claim()).find((j) => j.id === test.id);
      expect(claimed.page).toMatchObject({ width_mm: 215.9 });
      expect(claimed.html).toContain('hojas');
    });
  });

  it('un documento largo tiene más tiempo para salir que un ticket', async () => {
    const minutes = async (printer: any) => {
      await store(() => t.jobs.printTest(printer.id, `m-${printer.id}`));
      const [job] = await claim();
      await store(() => t.agentJobs.start(agent.id, job.id, job.claim_id));
      const row = t.db.rows('print_jobs').find((j) => j.id === job.id)!;
      return Math.round((row.lease_expires_at - row.printing_started_at) / 60_000);
    };
    expect(await minutes(roll)).toBe(3);
    expect(await minutes(sheets)).toBe(10);
  });

  describe('certificados de retención', () => {
    const ACCOUNTANT = ['withholding:read'];
    const send = (over: any = {}, permissions = ACCOUNTANT) =>
      store(
        () =>
          t.jobs.enqueueLocal({
            document: 'withholding_practiced', document_id: '3-2026', title: 'Certificado',
            html: sheetOf('@page { size: A4; margin: 20mm; }'), copies: 1, request_id: randomUUID(), ...over,
          }),
        permissions,
      );

    it('salen por su impresora, con su propia página', async () => {
      expect(await send()).toEqual({ job: null });
      t.route(STORE, 'withholding_practiced', sheets);
      expect((await send()).job).toMatchObject({ format_type: 'withholding_practiced', title: 'Certificado' });
      const [job] = await claim();
      expect(job.page).toEqual({
        width_mm: 210, height_mm: 297, margins: { top: 20, right: 20, bottom: 20, left: 20 },
      });
      expect(job.layout).toEqual({ width_mm: 210, is_roll: false });
    });

    it('sin una página que se entienda no entra a la cola', async () => {
      t.route(STORE, 'withholding_practiced', sheets);
      const invalid = ErrorCodes.VENDIX_PRINT_SHEET_INVALID_001.code;
      await rejects(send({ html: sheetOf('@page { size: 80mm auto; margin: 0; }') }), invalid);
      await rejects(send({ html: `${sheetOf(LETTER)}<script>1</script>` }), invalid);
    });

    it('la caja no los imprime ni los ve; quien lleva las retenciones no ve los tickets', async () => {
      t.route(STORE, 'withholding_employee_certificate', sheets);
      t.route(STORE, 'quotation', sheets);
      await rejects(
        send({ document: 'withholding_employee_certificate' }, ['store:pos:access']),
        ErrorCodes.AUTH_PERM_001.code,
      );
      const { job } = await send({ document: 'withholding_employee_certificate' });
      await print('quotation', '5');
      const seen = async (permissions: string[]) =>
        (await store(() => t.jobs.list({}), permissions)).data.map((j) => j.format_type);
      expect(await seen(['store:pos:access'])).toEqual(['quotation']);
      expect(await seen(ACCOUNTANT)).toEqual(['withholding_employee_certificate']);
      expect((await seen(['store:pos:access', ...ACCOUNTANT])).length).toBe(2);
      expect(await seen([])).toEqual([]);
      await rejects(
        store(() => t.jobs.takeForBrowser(job!.id, randomUUID())),
        ErrorCodes.AUTH_PERM_001.code,
      );

      // En vivo, lo mismo.
      const controller = new VendixPrintController(
        t.agents, t.routes, t.jobs, t.agentJobs, t.destinations, t.hub, { success: (d: unknown) => d } as any, {} as any,
      );
      const received: unknown[] = [];
      const stream = await store(async () => controller.stream());
      const subscription = stream.subscribe((message: any) => received.push(message));
      const before = received.length;
      await store(() => t.jobs.publish(job!.id), ACCOUNTANT);
      expect(received.length).toBe(before);
      subscription.unsubscribe();
    });
  });

  describe('página de la plantilla', () => {
    it('es la que se ve en la vista previa: tamaño, orientación y márgenes', () => {
      const of = (css: string) => sheetPageOf(sheetOf(css));
      const box = (width_mm: number, height_mm: number, [top, right, bottom, left]: number[]) => ({
        width_mm, height_mm, margins: { top, right, bottom, left },
      });
      expect(of(LETTER)).toEqual(box(215.9, 279.4, [18, 18, 18, 18]));
      expect(of('@page{size:279.4mm 215.9mm;margin:10mm 12mm}')).toEqual(box(279.4, 215.9, [10, 12, 10, 12]));
      expect(of('@page{size:215.9mm 139.7mm;margin:5mm 6mm 7mm 8mm}')).toEqual(box(215.9, 139.7, [5, 6, 7, 8]));
      expect(of('@page{size:letter landscape;margin:0}')).toEqual(box(279.4, 215.9, [0, 0, 0, 0]));
      // Manda la última regla, como en el navegador.
      expect(of(`${LETTER} @page { size: A4; }`)).toEqual(box(210, 297, [18, 18, 18, 18]));
    });

    it('un rollo, una medida rara o unos márgenes que no dejan espacio no son una hoja', () => {
      for (const css of [
        '', '@page{size:80mm auto;margin:0}', '@page{size:letter}', '@page{size:10in 8in;margin:1mm}',
        '@page{size:215.9mm 279.4mm;margin:140mm}', '@page{size:80mm 200mm;margin:2mm}',
      ]) {
        expect(sheetPageOf(sheetOf(css))).toBeNull();
      }
    });

    it('lee la de cada plantilla de fábrica', () => {
      const saved = resolve(
        __dirname, '../print-formats/services/__tests__/__fixtures__/print-output-parity',
      );
      for (const format of ['quotation', 'purchase_order', 'fiscal_electronic_invoice', 'dispatch_route', 'dispatch_note']) {
        const page = sheetPageOf(readFileSync(resolve(saved, `factory-${format}.html`), 'utf8'));
        expect({ [format]: page !== null }).toEqual({ [format]: true });
      }
    });
  });

  it('hojas desde la 1.1 de Vendix Print', () => {
    expect([null, '', '1.0.9', '0.9'].map(supportsSheets)).toEqual([false, false, false, false]);
    expect(['1.1.0', '1.10.0', '2.0'].map(supportsSheets)).toEqual([true, true, true]);
  });
});

describe('isSafeLocalSheet', () => {
  it.each(['<img src=x onerror="1">', '<svg/onload=1>', '<img src="x"onload=1>', '<p\n ONCLICK = 1>', '<script>1</script>'])(
    'no guarda %s',
    (html) => expect(isSafeLocalSheet(html)).toBe(false),
  );

  it.each(['<p>Pan con queso = $5</p>', '<img src="data:image/png;base64,iVBOR/onAbc=">', '<td data-on="1">Limón</td>'])(
    'guarda %s',
    (html) => expect(isSafeLocalSheet(html)).toBe(true),
  );
});
