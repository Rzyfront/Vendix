/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the service only needs `capture`.
jest.mock('../../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { MODULE_METADATA } from '@nestjs/common/constants';
import * as request from 'supertest';
import { closeTwoStoreHarness, describeTwoStores, withTwoStores, type TwoStoreHarness } from '../../../../../../test/imports/two-store.harness';
import { buildHandZip } from '../../extract/tabular/tabular.fixtures-spec';
import { AGENT_IMPORT_GUARD_KEY } from '../../vex/agent-import.guard';
import { OWNER, READ, SALES, SALES_TABLE, archiveQueryWorld } from '../import-archive-query.world-spec';
import { ImportArchiveAttachmentsController } from './import-archive-attachments.controller';

/**
 * u6-14 · documentos adjuntos del archivo histórico (§18.2; D21, S25), contra
 * Postgres real y con tres tiendas.
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero subir en un ZIP los
 * PDF de mis facturas viejas y encontrar cada uno en su venta, para mostrarle
 * la factura a un cliente sin volver a pagar el otro programa.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */
type World = Awaited<ReturnType<typeof archiveQueryWorld>>;
const BASE = '/api/store/imports/archive';
const pdf = (text: string) => Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`);
const sale = (n: number, document = `52${String(n).padStart(6, '0')}`) => [`FV-${n}`, '2025-04-15', document, `Cliente ${n}`, '74500', 'Ana'];
const out = () => ({ outcome: 'out_of_scope', failure_code: 'historical_sales' });

async function within(fn: (w: World, h: TwoStoreHarness) => Promise<void>): Promise<void> {
  await withTwoStores(async (h) => {
    const w = await archiveQueryWorld(h);
    try {
      await fn(w, h);
    } finally {
      await w.app.close();
    }
  });
}

const http = (w: World) => request(w.app.getHttpServer());
const uploads = (w: World) => w.bucket.liveKeys().filter((key) => key.includes('/archive-attachments/'));
const kept = (w: World) => w.bucket.liveKeys().filter((key) => key.includes('/attachments/'));

/** As the browser: where to, the PUT, and «ya subió». */
async function send(w: World, set: number, entries: { name: string; data: Buffer; declaredSize?: number }[]) {
  const zip = buildHandZip(entries);
  const asked = await http(w).post(`${BASE}/${set}/attachments/upload`).send({ file_name: 'facturas.zip', size_bytes: zip.length });
  expect(asked.status).toBe(200);
  const { upload_id, upload_url, headers } = asked.body.data;
  w.bucket.presignedPut(decodeURIComponent(new URL(upload_url).pathname.slice(1)), headers, zip);
  return http(w).post(`${BASE}/${set}/attachments`).send({ upload_id });
}

it('las rutas van antes de las de una importación y las que guardan solo se usan desde la pantalla', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ImportsModule } = require('../../imports.module');
  const names = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ImportsModule).map((c: { name: string }) => c.name);
  expect(names.indexOf('ImportArchiveAttachmentsController')).toBeGreaterThanOrEqual(0);
  expect(names.indexOf('ImportArchiveAttachmentsController')).toBeLessThan(names.indexOf('ImportsController'));
  for (const route of ['upload', 'save'] as const) {
    expect(Reflect.getMetadata(AGENT_IMPORT_GUARD_KEY, ImportArchiveAttachmentsController.prototype[route])).toMatchObject({ mark: 'importer_only' });
  }
});

describeTwoStores('Documentos adjuntos del archivo histórico · Postgres (u6-14)', () => {
  jest.setTimeout(180_000);
  afterAll(() => closeTwoStoreHarness());

  it('200 facturas en PDF quedan unidas a su venta y lo que no enlaza queda sin vincular', async () => {
    await within(async (w, h) => {
      const numbers = Array.from({ length: 200 }, (_, i) => i + 1001);
      const { sets, run } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [SALES, ...numbers.map((n) => sale(n))] }]);
      const res = await send(w, sets[0], [...numbers.map((n) => ({ name: `2025/FV-${n}.pdf`, data: pdf(`FV-${n}`) })), { name: 'contrato.pdf', data: pdf('contrato') }, { name: 'leeme.txt', data: Buffer.from('hola') }]);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ saved: 201, linked: 200, unlinked: 1, repeated: 0, skipped: [{ file_name: 'leeme.txt', reason: 'not_pdf_or_image' }] });

      for (const at of [0, 73, 199]) {
        const { body } = await http(w).get(`${BASE}/${sets[0]}/attachments`).query({ row: at + 2 });
        expect(body.data.map((d: any) => [d.file_name, d.document_number])).toEqual([[`FV-${numbers[at]}.pdf`, `FV-${numbers[at]}`]]);
      }
      const loose = await http(w).get(`${BASE}/${sets[0]}/attachments`).query({ unlinked: true });
      expect(loose.body.data.map((d: any) => d.file_name)).toEqual(['contrato.pdf']);
      expect(loose.body.meta).toMatchObject({ total: 201, unlinked: 1 });

      const file = await http(w).get(`${BASE}/${sets[0]}/attachments/${loose.body.data[0].id}/file`).buffer(true).parse((r, done) => {
        const parts: Buffer[] = [];
        r.on('data', (part: Buffer) => parts.push(part)).on('end', () => done(null, Buffer.concat(parts)));
      });
      expect(file.body).toEqual(pdf('contrato'));
      // Never opened by the browser as part of Vendix.
      expect(file.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff' });
      expect(file.headers['content-disposition']).toContain('attachment');

      expect(kept(w)).toHaveLength(201);
      expect(kept(w).every((key) => key.startsWith(`imports-archive/${h.a.organization_id}/${h.a.store_id}/${run.public_id}/attachments/${sets[0]}/`))).toBe(true);
      expect(w.bucket.versionsOf(kept(w)[0])[0].sse).toBe('AES256');
      expect(uploads(w)).toEqual([]);
      expect((await w.audits('import.archive_attachments_added')).map((a: any) => a.metadata ?? a.new_values)).toHaveLength(1);
    });
  });

  it('el mismo ZIP otra vez no guarda nada dos veces, y un corte se termina repitiéndolo', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [SALES, sale(1), sale(2), sale(3)] }]);
      const files = [1, 2, 3].map((n) => ({ name: `FV-${n}.pdf`, data: pdf(`FV-${n}`) }));
      let puts = 0;
      w.hooks.before = (name, input) => {
        if (name === 'PutObjectCommand' && String(input.Key).includes('/attachments/') && ++puts > 1) throw new Error('S3 down');
      };
      const cut = await send(w, sets[0], files);
      expect(cut.status).toBe(503);
      expect(JSON.stringify(cut.body)).toContain('Sube el mismo ZIP otra vez');
      w.hooks.before = undefined;
      // Only what is whole is shown.
      const { body } = await http(w).get(`${BASE}/${sets[0]}/attachments`);
      expect(body.data).toHaveLength(kept(w).length);
      expect((await send(w, sets[0], files)).body.data).toMatchObject({ saved: 2, repeated: 1 });
      expect((await send(w, sets[0], files)).body.data).toMatchObject({ saved: 0, repeated: 3 });
      expect(kept(w)).toHaveLength(3);
    });
  });

  it('el mismo PDF en dos carpetas del ZIP cuenta una vez, y «FV-1032» se une a la venta 1032', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [SALES, ['1032', ...sale(1032).slice(1)]] }]);
      const file = { name: 'a/FV-1032.pdf', data: pdf('1032') };
      expect((await send(w, sets[0], [file, { ...file, name: 'b/FV-1032.pdf' }])).body.data).toMatchObject({ saved: 1, linked: 1, repeated: 1 });
    });
  });

  it('QUI-1471 · con el prefijo en otra columna, «FV-120.pdf» es de FV-120 y nunca de POS-120', async () => {
    await within(async (w, h) => {
      const lines = [['Prefijo', ...SALES], ['POS', '120', ...sale(120).slice(1)], ['FV', '121', ...sale(121).slice(1)], ['FV', '122', ...sale(122).slice(1)], ['POS', '122', ...sale(122).slice(1)]];
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines }]);
      const files = ['FV-120.pdf', 'FV-121.pdf', '121.pdf', 'FV-122.pdf'].map((name) => ({ name, data: pdf(name) }));
      // The 122 is in both series: in doubt it waits in «Documentos sin vincular».
      expect((await send(w, sets[0], files)).body.data).toMatchObject({ saved: 4, linked: 2, unlinked: 2 });
      const of = async (row: number) => (await http(w).get(`${BASE}/${sets[0]}/attachments`).query({ row })).body.data.map((d: any) => d.file_name).sort();
      expect([await of(2), await of(3)]).toEqual([[], ['121.pdf', 'FV-121.pdf']]);
    });
  });

  it('un conjunto eliminado mientras esperaba el turno responde que ya no está, sin dejar nada', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [SALES, sale(1)] }]);
      const hold = w.lock.hold.bind(w.lock);
      jest.spyOn(w.lock, 'hold').mockImplementationOnce(async (store_id: number, work: () => Promise<any>) => {
        await h.tx.import_archive_entries.deleteMany({ where: { archive_id: sets[0], store_id: h.a.store_id } });
        await h.tx.import_archives.deleteMany({ where: { id: sets[0], store_id: h.a.store_id } });
        return hold(store_id, work);
      });
      expect((await send(w, sets[0], [{ name: 'FV-1.pdf', data: pdf('1') }])).status).toBe(404);
      expect([...kept(w), ...uploads(w)]).toEqual([]);
    });
  });

  it('«10482.pdf» y «FV_0010483.pdf» se unen a FV-10482 y FV-10483; con dos ventas posibles, no', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [SALES, ...['FV-10482', 'FV-10483', 'FV-7', 'B-7'].map((number) => [number, '2025-04-15', '52123456', 'Laura Gómez', '74500', 'Ana'])] }]);
      expect((await send(w, sets[0], ['10482.pdf', 'FV_0010483.pdf', '7.pdf'].map((name) => ({ name, data: pdf(name) })))).body.data).toMatchObject({ saved: 3, linked: 2, unlinked: 1 });
      const { body } = await http(w).get(`${BASE}/${sets[0]}/attachments`).query({ row: 2 });
      expect(body.data.map((d: any) => [d.file_name, d.document_number])).toEqual([['10482.pdf', 'FV-10482']]);
    });
  });

  it('si otro cambio tiene el turno, el ZIP que subió no se queda esperando', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [SALES, sale(1)] }]);
      await w.lock.hold(h.a.store_id, async () => {
        expect((await send(w, sets[0], [{ name: 'FV-1.pdf', data: pdf('1') }])).status).toBe(409);
      });
      expect([...kept(w), ...uploads(w)]).toEqual([]);
    });
  });

  it.each([
    ['una copia de seguridad', { name: 'base.bak', data: Buffer.from('x') }],
    ['una ruta que se sale', { name: '../../FV-2.pdf', data: pdf('2') }],
    ['una bomba', { name: 'FV-2.pdf', data: Buffer.alloc(3 * 1024 * 1024, 0x61), declaredSize: 1_024 }],
  ])('con %s adentro no se guarda ninguno', async (_what, bad) => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [SALES, sale(1)] }]);
      expect((await send(w, sets[0], [{ name: 'FV-1.pdf', data: pdf('1') }, bad])).status).toBe(415);
      expect(kept(w)).toEqual([]);
      expect(uploads(w)).toEqual([]);
      expect(await h.tx.import_archive_attachments.count({ where: { store_id: h.a.store_id } })).toBe(0);
    });
  });

  it('un .bak suelto tampoco se acepta', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [SALES, sale(1)] }]);
      const res = await http(w).post(`${BASE}/${sets[0]}/attachments/upload`).send({ file_name: 'respaldo.bak', size_bytes: 10 });
      expect(res.status).toBe(415);
      expect(JSON.stringify(res.body)).toContain('copia de seguridad');
    });
  });

  it('otra tienda, de la misma organización o no, no los ve ni agrega; sin permiso tampoco', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [SALES, sale(1)] }]);
      await send(w, sets[0], [{ name: 'FV-1.pdf', data: pdf('1') }]);
      const [{ id }] = (await http(w).get(`${BASE}/${sets[0]}/attachments`)).body.data;
      for (const other of [h.b, h.c]) {
        w.as(other);
        expect((await http(w).get(`${BASE}/${sets[0]}/attachments`)).status).toBe(404);
        expect((await http(w).get(`${BASE}/${sets[0]}/attachments/${id}/file`)).status).toBe(404);
        expect((await http(w).post(`${BASE}/${sets[0]}/attachments/upload`).send({ file_name: 'a.zip', size_bytes: 10 })).status).toBe(404);
      }
      w.as(h.a, OWNER.filter((p) => p !== READ));
      expect((await http(w).get(`${BASE}/${sets[0]}/attachments`)).status).toBe(403);
      expect((await http(w).post(`${BASE}/${sets[0]}/attachments/upload`).send({ file_name: 'a.zip', size_bytes: 10 })).status).toBe(403);
      w.as(h.a, [READ, 'store:imports:read']);
      expect((await http(w).post(`${BASE}/${sets[0]}/attachments/upload`).send({ file_name: 'a.zip', size_bytes: 10 })).status).toBe(403);
    });
  });
});
