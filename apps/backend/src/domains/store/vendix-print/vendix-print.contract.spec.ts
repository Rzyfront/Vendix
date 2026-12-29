import { readFileSync } from 'fs';
import { resolve } from 'path';
import { ValidationPipe } from '@nestjs/common';
import { buildVendixPrint, inStore } from '../../../testing/vendix-print.fixture';
import {
  ClaimPrintJobsDto,
  PairPrintAgentDto,
  PrintAgentHeartbeatDto,
  PrintJobResultDto,
  StartPrintJobDto,
  SyncPrintersDto,
} from './dto/print-agent.dto';
import {
  CreateLocalPrintJobDto,
  CreatePrintJobDto,
  SavePrintRouteDto,
  UpdatePrintPrinterDto,
} from './dto/vendix-print.dto';
import { ErrorCodes } from '../../../common/errors';

/**
 * Como dueño, quiero que un PC con una versión anterior de Vendix Print siga
 * imprimiendo aunque Vendix se actualice primero.
 *
 * `contrato-v1.json` es lo que envía y lee la app ya instalada; sus pruebas en
 * Rust usan el mismo archivo. Si este spec falla, el cambio deja sin imprimir a
 * quien no ha actualizado: hay que volver a aceptar lo de antes.
 */
const contract = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../../print/contrato-v1.json'), 'utf8'),
);
const { peticiones, respuestas } = contract;
const STORE = 1;

/** El mismo filtro global de `main.ts`: un campo desconocido es un 400. */
const pipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
  transformOptions: { enableImplicitConversion: true },
});
const accept = <T>(metatype: new () => T, body: unknown): Promise<T> =>
  pipe.transform(body, { type: 'body', metatype });

/** Todo lo que la app lee sigue ahí, con el mismo tipo. Puede haber más. */
function expectReadable(actual: any, expected: any): void {
  if (Array.isArray(expected)) {
    expect(actual.length).toBeGreaterThan(0);
    return expectReadable(actual[0], expected[0]);
  }
  for (const [key, value] of Object.entries(expected)) {
    expect({ [key]: typeof actual[key] }).toEqual({ [key]: typeof value });
  }
}

describe('Vendix Print — contrato v1 con la app instalada', () => {
  it('acepta cada petición tal como la envía la app', async () => {
    await accept(PairPrintAgentDto, peticiones.pair);
    await accept(PrintAgentHeartbeatDto, peticiones.heartbeat);
    await accept(SyncPrintersDto, peticiones.printers);
    await accept(ClaimPrintJobsDto, peticiones.claim);
    await accept(StartPrintJobDto, peticiones.start);
    for (const result of peticiones.result) await accept(PrintJobResultDto, result);
    await expect(accept(StartPrintJobDto, { ...peticiones.start, otro: 1 })).rejects.toThrow();
  });

  it('acepta las impresoras Bluetooth y USB de Vendix Print para Android', async () => {
    const { peticiones: android } = JSON.parse(
      readFileSync(resolve(__dirname, '../../../../../print-android/contrato-v1-android.json'), 'utf8'),
    );
    expect(await accept(SyncPrintersDto, android.printers)).toMatchObject(android.printers);
    const [printer] = android.printers.printers;
    const unknown = { printers: [{ ...printer, connection: 'otra' }] };
    await expect(accept(SyncPrintersDto, unknown)).rejects.toThrow();
  });

  it('acepta lo que envían las pantallas de Vendix al imprimir', async () => {
    const request_id = '3f0c1a52-6a0e-4a86-9f5b-1d2f7a1c9e44';
    const bodies = [
      { format_type: 'kitchen_ticket', document_id: '10', trigger: 'auto' },
      { format_type: 'kitchen_ticket', document_id: '10:correction:101:1:3', trigger: 'manual', request_id },
      { format_type: 'pos_sale_ticket', document_id: '81', trigger: 'auto', request_id },
      { format_type: 'pos_sale_ticket', document_id: '81', trigger: 'manual', request_id, notices: ['fe_pending', 'pre_bill'] },
      { format_type: 'pos_electronic_invoice', document_id: '5', trigger: 'manual', request_id },
      { format_type: 'dispatch_note', document_id: '6', trigger: 'manual', request_id },
      { format_type: 'cash_session_close', document_id: '7', trigger: 'manual', request_id },
      { format_type: 'quotation', document_id: '8', trigger: 'manual', request_id },
      { format_type: 'purchase_order', document_id: '9', trigger: 'manual', request_id },
      { format_type: 'fiscal_electronic_invoice', document_id: '10', trigger: 'manual', request_id },
      { format_type: 'dispatch_route', document_id: '11', trigger: 'manual', request_id },
    ];
    for (const body of bodies) expect(await accept(CreatePrintJobDto, body)).toMatchObject(body);
    await expect(accept(CreatePrintJobDto, { ...bodies[3], notices: ['otro'] })).rejects.toThrow();
    // Un certificado lo arma la pantalla: se asigna, pero no se pide por su número.
    const certificate = { format_type: 'withholding_practiced' };
    await expect(accept(CreatePrintJobDto, { ...bodies[3], ...certificate })).rejects.toThrow();
    await accept(SavePrintRouteDto, { ...certificate, printer_id: 1 });

    const local = {
      document: 'pre_bill', document_id: 'cart', title: 'Ticket', html: '<html></html>', copies: 1,
      width_mm: 80, printable_width_mm: 72, content_width_mm: 69.5, request_id, order_id: 50,
    };
    expect(await accept(CreateLocalPrintJobDto, local)).toMatchObject(local);
    await expect(accept(CreateLocalPrintJobDto, { ...local, width_mm: 216 })).rejects.toThrow();
    const { width_mm: _, printable_width_mm: __, content_width_mm: ___, ...sheet } = local;
    await expect(accept(CreateLocalPrintJobDto, sheet)).rejects.toThrow();
    const localCertificate = { ...sheet, document: 'withholding_practiced' };
    expect(await accept(CreateLocalPrintJobDto, localCertificate)).toMatchObject(localCertificate);
  });

  it('responde todo lo que la app lee, en el recorrido completo', async () => {
    const t = buildVendixPrint();
    const { code } = await inStore(STORE, () => t.agents.createPairingCode(), 9);
    const body = await accept(PairPrintAgentDto, { ...peticiones.pair, code });
    const link = await t.agents.pair(body);
    expectReadable(link, respuestas.pair);
    expect(link.token).toMatch(/^vdxp_[\w-]{43}$/);

    const store = <T>(run: () => Promise<T>) => inStore(STORE, run);
    const id = link.agent_id;
    expectReadable(await store(() => t.agents.heartbeat(id, peticiones.heartbeat)), respuestas.heartbeat);
    const printers = await accept(SyncPrintersDto, peticiones.printers);
    expectReadable(await store(() => t.agents.syncPrinters(id, printers)), respuestas.printers);
    const listed = await store(() => t.agents.agentPrinters(id));
    expectReadable(listed, respuestas.printers);

    await store(() => t.jobs.printTest(listed[0].id, 'pulsacion-1'));
    const claimed = (await store(() => t.agentJobs.claim(id, peticiones.claim.limit))) as any[];
    expectReadable(claimed, respuestas.claim);
    const [{ id: job, claim_id }] = claimed;
    expect(await store(() => t.agentJobs.start(id, job, claim_id))).toEqual(respuestas.start);
    const done = await store(() => t.agentJobs.result(id, job, { ...peticiones.result[0], claim_id }));
    expect(done).toEqual(respuestas.result);
  });

  it('lleva a la app la resolución elegida en Vendix, y vacía si es automática', async () => {
    const { respuestas: added } = JSON.parse(
      readFileSync(resolve(__dirname, '../../../../../print/contrato-v1-resolucion.json'), 'utf8'),
    );
    const t = buildVendixPrint();
    const { agent, printers } = t.linkAgent(STORE, 'Caja', 'Cocina');
    const store = <T>(run: () => Promise<T>) => inStore(STORE, run);
    const choose = async (body: unknown) =>
      t.agents.updatePrinter(printers[0].id, await accept(UpdatePrintPrinterDto, body));
    const claimed = async (printer: any, key: string) => {
      await store(() => t.jobs.printTest(printer.id, key));
      return ((await store(() => t.agentJobs.claim(agent.id))) as any[])[0].dpi ?? null;
    };

    await store(() => choose({ dpi: 180 }));
    const listed = (await store(() => t.agents.agentPrinters(agent.id))) as any[];
    expect(listed.map((p) => p.dpi ?? null)).toEqual(added.printers.map((p: any) => p.dpi));
    expect([await claimed(printers[0], 'a'), await claimed(printers[1], 'b')]).toEqual(
      added.claim.map((s: any) => s.dpi),
    );

    // Cambiar otra cosa no la toca; volver a «Automática» la borra.
    await store(() => choose({ paper_width_mm: 58 }));
    expect(await claimed(printers[0], 'c')).toBe(180);
    await store(() => choose({ dpi: null }));
    expect(await claimed(printers[0], 'd')).toBeNull();
    await expect(accept(UpdatePrintPrinterDto, { dpi: 300 })).rejects.toThrow();
  });

  it('lleva a la app la página de una hoja, y ninguna en un rollo', async () => {
    const { respuestas: added } = JSON.parse(
      readFileSync(resolve(__dirname, '../../../../../print/contrato-v1-hojas.json'), 'utf8'),
    );
    const t = buildVendixPrint();
    const { agent, printers } = t.linkAgent(STORE, 'Oficina', 'Caja');
    printers[0].paper_width_mm = 216;
    const store = <T>(run: () => Promise<T>) => inStore(STORE, run);
    for (const { id } of printers) await store(() => t.jobs.printTest(id, `p-${id}`));
    const [sheet, roll] = (await store(() => t.agentJobs.claim(agent.id))) as any[];
    expectReadable(sheet.page, added.claim[0].page);
    expectReadable(sheet.page.margins, added.claim[0].page.margins);
    expect(sheet.paper_width_mm).toBe(added.claim[0].paper_width_mm);
    expect(roll.page).toBe(added.claim[1].page);
  });

  it('el rechazo de un equipo desvinculado conserva su código', () => {
    const { httpStatus, code } = ErrorCodes.VENDIX_PRINT_AGENT_UNAUTHORIZED_001;
    expect({ status: httpStatus, error_code: code }).toEqual(contract.error_desvinculado);
  });
});
