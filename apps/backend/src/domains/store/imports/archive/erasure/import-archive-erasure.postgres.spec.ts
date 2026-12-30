/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the service only needs `capture`.
jest.mock('../../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { gunzipSync } from 'node:zlib';
import { MODULE_METADATA } from '@nestjs/common/constants';
import * as request from 'supertest';
import { closeTwoStoreHarness, describeTwoStores, withTwoStores, type HarnessStore, type TwoStoreHarness } from '../../../../../../test/imports/two-store.harness';
import { buildHandZip } from '../../extract/tabular/tabular.fixtures-spec';
import { AGENT_IMPORT_GUARD_KEY } from '../../vex/agent-import.guard';
import { importArchiveSecret, importDocumentHmac } from '../import-archive-index';
import { DELETE, OWNER, SALES, SALES_TABLE, archiveQueryWorld, type KeptSheet } from '../import-archive-query.world-spec';
import { ImportArchiveErasureController } from './import-archive-erasure.controller';

/**
 * u6-14 · borrar un conjunto y los datos de una persona (§18.2; D21, S20,
 * S25), contra Postgres real y con tres tiendas.
 *
 * Como dueño de una tienda, quiero borrar los datos de una persona que me lo
 * pidió con solo escribir su documento, para cumplirle sin perder los de los
 * demás clientes.
 *
 * Pasos en pantalla: Configuración → Importación inteligente → «Datos del
 * sistema anterior» → «Borrar datos de una persona» → escribo su documento →
 * leo qué se va a borrar → escribo ELIMINAR. Después busco su documento, su
 * nombre, su factura o su total y no sale; las demás personas siguen.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */
type World = Awaited<ReturnType<typeof archiveQueryWorld>>;
const BASE = '/api/store/imports/archive';
const DELETER = [...OWNER, DELETE];
const LAURA = '52123456';
const out = () => ({ outcome: 'out_of_scope', failure_code: 'historical_sales' });

async function within(fn: (w: World, h: TwoStoreHarness) => Promise<void>): Promise<void> {
  await withTwoStores(async (h) => {
    const w = await archiveQueryWorld(h);
    w.as(h.a, DELETER);
    try {
      await fn(w, h);
    } finally {
      await w.app.close();
    }
  });
}

const http = (w: World) => request(w.app.getHttpServer());
const post = (w: World, path: string, body: Record<string, unknown>) => http(w).post(`${BASE}${path}`).send(body);
const preview = (w: World, body: Record<string, unknown> = {}) => post(w, '/erasure/preview', { document: LAURA, ...body });
const erase = (w: World, body: Record<string, unknown> = {}) => post(w, '/erasure', { document: LAURA, typed_confirmation: 'eliminar', ...body });
const found = async (w: World, set: number, filter: Record<string, unknown>): Promise<number[]> => (await post(w, `/${set}/entries`, filter)).body.data.map((e: any) => e.row_number);

/** Everything S3 has of a store, every version of it, as text. */
function stored(w: World, store: HarnessStore): { key: string; text: string; versions: number }[] {
  const keys = [...new Set(w.bucket.writtenKeys)].filter((key) => key.includes(`/${store.organization_id}/${store.store_id}/`));
  return keys.flatMap((key) => {
    const versions = w.bucket.versionsOf(key).filter((v) => v.body !== null);
    return versions.map(({ body }) => ({ key, versions: versions.length, text: key.endsWith('.gz') ? gunzipSync(body!).toString('utf8') : body!.toString('latin1') }));
  });
}
const saying = (w: World, store: HarnessStore, ...texts: string[]): string[] =>
  stored(w, store).filter(({ text }) => texts.some((t) => text.includes(t))).map(({ key }) => key);

const FOUR: KeptSheet = {
  table: SALES_TABLE,
  result: out,
  lines: [
    SALES,
    ['FV-1031', '2025-03-01', '900.123.456-7', 'Ferretería Sol', '186000', 'Ana'],
    ['FV-1032', '2025-04-15', '52.123.456', 'Laura Gómez', '74500', 'Ana'],
    ['FV-1033', '2025-04-16', '900123456', 'Ferretería Sol', '312000', 'Luis'],
    ['FV-1034', '2026-01-20', '52123456', 'Laura Gómez', '-59900', 'Luis'],
  ],
};

it('las rutas van antes de las de una importación, solo desde la pantalla', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ImportsModule } = require('../../imports.module');
  const names = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ImportsModule).map((c: { name: string }) => c.name);
  expect(names.indexOf('ImportArchiveErasureController')).toBeGreaterThanOrEqual(0);
  expect(names.indexOf('ImportArchiveErasureController')).toBeLessThan(names.indexOf('ImportsController'));
  for (const route of ['preview', 'erase', 'remove'] as const) {
    expect(Reflect.getMetadata(AGENT_IMPORT_GUARD_KEY, ImportArchiveErasureController.prototype[route])).toMatchObject({ mark: 'importer_only' });
  }
});

describeTwoStores('Borrar del archivo histórico · Postgres (u6-14)', () => {
  jest.setTimeout(180_000);
  afterAll(() => closeTwoStoreHarness());

  it('borrar a una persona la quita de la búsqueda, de las descargas y de los trozos, sin tocar a las demás', async () => {
    await within(async (w, h) => {
      const { run, sources, sets } = await w.keep(h.a, [FOUR]);
      const { sets: theirs } = await w.keep(h.b, [FOUR]);
      const { sets: sister } = await w.keep(h.c, [FOUR]);
      const asked = (await post(w, `/${sets[0]}/export`, {}).expect(202)).body.data;
      await w.work(w.queue.jobs.get([...w.queue.jobs.keys()][0]));
      await http(w).get(`${BASE}/exports/${asked.export_id}/file`).expect(200);

      const before = (await preview(w).expect(200)).body.data;
      expect(before).toMatchObject({ rows: 2, by_index: 2, by_content: 0, originals: 1, blocked: [], next: null, names: ['Laura Gómez'] });
      expect(await found(w, sets[0], { document: LAURA })).toEqual([3, 5]);

      const done = (await erase(w).expect(200)).body.data;
      expect(done).toMatchObject({ rows: 2, by_index: 2, originals: 1, blocked: [], next: null });

      for (const filter of [{ document: LAURA }, { name: 'Laura Gómez' }, { number: 'FV-1032' }, { total_min: 74500, total_max: 74500 }, { date_from: '2026-01-20', date_to: '2026-01-20' }]) {
        expect(await found(w, sets[0], filter)).toEqual([]);
      }
      const all = (await post(w, `/${sets[0]}/entries`, {})).body.data;
      expect(all.map((e: any) => [e.row_number, e.state_text, e.third_party, e.document_number, e.total])).toEqual([
        [2, 'Solo consulta', 'Ferretería Sol', 'FV-1031', expect.anything()],
        [3, 'Dato eliminado a solicitud', null, null, null],
        [4, 'Solo consulta', 'Ferretería Sol', 'FV-1033', expect.anything()],
        [5, 'Dato eliminado a solicitud', null, null, null],
      ]);
      const mate = (await http(w).get(`${BASE}/${sets[0]}/entries/2`).expect(200)).body.data;
      expect(mate.columns.map((c: any) => c.value)).toEqual(FOUR.lines[1]);
      expect(JSON.stringify((await http(w).get(`${BASE}/${sets[0]}/entries/3`)).body)).not.toMatch(/Laura|52\.?123/);

      // S3: rows, original and Excel, with their old versions.
      expect(saying(w, h.a, '52123456', '52.123.456', 'Laura', 'FV-1032')).toEqual([]);
      expect(stored(w, h.a).every(({ versions }) => versions === 1)).toBe(true);
      expect(stored(w, h.a).filter(({ key }) => key.includes('archive-exports'))).toEqual([]);
      await http(w).get(`${BASE}/exports/${asked.export_id}/file`).expect(404);
      const [source] = await h.tx.import_sources.findMany({ where: { id: sources[0] } });
      expect(source.archive_deleted_at).not.toBeNull();

      // Index: 0, and its fields empty.
      const hmac = importDocumentHmac(importArchiveSecret()!, h.a.store_id, LAURA);
      expect(await h.tx.import_archive_entries.count({ where: { store_id: h.a.store_id, document_hmac: hmac } })).toBe(0);
      const gone = await h.tx.import_archive_entries.findMany({ where: { archive_id: sets[0], state: 'erased' } });
      expect(gone).toHaveLength(2);
      for (const row of gone) expect(row).toMatchObject({ document_hmac: null, document_number: null, total: null, entry_date: null, reason: null, name_hmacs: [] });

      // The trace says that it was done and not to whom.
      const logs = [...(await w.audits('import.archive_person_searched')), ...(await w.audits('import.archive_person_erased')), ...(await w.audits('import.original_deleted'))];
      expect(logs.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(logs.map((l: any) => l.metadata))).not.toMatch(new RegExp(`Laura|52\\.?123\\.?456|${hmac}`));

      // Nobody else lost anything.
      for (const [store, set] of [[h.b, theirs[0]], [h.c, sister[0]]] as const) {
        w.as(store, DELETER);
        expect(await found(w, set, { document: LAURA })).toEqual([3, 5]);
        expect(saying(w, store, 'Laura')).toHaveLength(2);
      }
      // A new state of the rows does not bring them back.
      await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status: 'pending' } });
      await w.writer.execute({ id: run.id, store_id: h.a.store_id });
      w.as(h.a, DELETER);
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([3, 5]);
    });
  });

  it.each([
    ['CardCode', { table: SALES_TABLE, result: out, lines: [['DocNum', 'DocDate', 'CardCode', 'CardName', 'DocTotal'], ['1', '2025-01-02', 'C52123456', 'Laura Gómez', '100'], ['2', '2025-01-03', 'C79555666', 'Pedro Ruiz', '200']] }],
    ['Recibí de', { result: () => null, table: { unsupported_kind: 'historical_receipts' }, lines: [['Recibo', 'Fecha', 'Recibí de', 'Valor'], ['RC-1', '2025-01-02', 'Laura Gómez CC 52.123.456', '100'], ['RC-2', '2025-01-03', 'Pedro Ruiz CC 79.555.666', '200']] }],
  ] as [string, KeptSheet][])('el documento en «%s», que el índice no conoce, también se quita de los trozos', async (_column, sheet) => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sheet]);
      const seen = (await preview(w).expect(200)).body.data;
      expect(seen).toMatchObject({ rows: 1, by_index: 0, by_content: 1 });
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 1, by_content: 1 });
      expect(saying(w, h.a, '52123456', '52.123.456', 'Laura')).toEqual([]);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(1);
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([2]);
      expect((await preview(w)).body.data).toMatchObject({ rows: 0, mentions: 0, attachments: 0, originals: 0 });
    });
  });

  it('como vendedora de otro: la venta sigue y solo se van sus datos', async () => {
    await within(async (w, h) => {
      const lines = [['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total', 'Vendedor', 'Cédula vendedor'], ['FV-1', '2025-01-02', '79555666', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'], ['FV-2', '2025-01-02', '', '', '300', 'Laura Gómez', '52123456']];
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines }]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 2, originals: 1 });
      expect(await found(w, sets[0], { number: 'FV-1' })).toEqual([2]);
      expect(await found(w, sets[0], { document: '79555666' })).toEqual([2]);
      expect(await found(w, sets[0], { document: LAURA })).toEqual([]);
      const row = (await http(w).get(`${BASE}/${sets[0]}/entries/2`)).body.data;
      expect(row.columns.map((c: any) => c.value)).toEqual(['FV-1', '2025-01-02', '79555666', 'Pedro Ruiz', '100', 'Dato eliminado a solicitud', 'Dato eliminado a solicitud']);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
    });
  });

  it('las otras líneas de su factura también; las de un número que comparte con otro, no', async () => {
    await within(async (w, h) => {
      const lines = [
        ['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Producto', 'Total'],
        ['FV-1', '2025-01-02', '52123456', 'Laura Gómez', 'Mesa', '100'], ['FV-1', '2025-01-02', '', '', 'Silla', '50'],
        ['CE-7', '2025-01-02', '52123456', 'Laura Gómez', 'Abono', '10'], ['CE-7', '2025-01-02', '79555666', 'Pedro Ruiz', 'Abono', '10'], ['CE-7', '2025-01-02', '', '', 'Bancos', '20'],
      ];
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines }]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 3, by_index: 2, same_invoice: 1 });
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([2, 3, 4]);
      expect(await found(w, sets[0], { number: 'CE-7' })).toEqual([5, 6]);
    });
  });

  it('el mismo nombre sin documento solo se borra si se confirma', async () => {
    await within(async (w, h) => {
      const lines = [SALES, ['FV-1', '2025-01-02', '52123456', 'Laura Gómez', '100', 'Ana'], ['FV-2', '2025-01-03', '', 'GÓMEZ LAURA', '200', 'Ana'], ['FV-3', '2025-01-03', '79555666', 'Laura Gómez', '300', 'Ana']];
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines }]);
      expect((await preview(w)).body.data).toMatchObject({ rows: 1, same_name: 0, names: ['Laura Gómez'] });
      expect((await preview(w, { names: ['Laura Gómez'] })).body.data).toMatchObject({ rows: 2, same_name: 1 });
      expect((await erase(w, { names: ['Laura Gómez'] })).body.data).toMatchObject({ rows: 2, same_name: 1 });
      // Another person with the same name keeps their sale.
      expect(await found(w, sets[0], { name: 'Laura' })).toEqual([4]);
    });
  });

  it('con el archivo incompleto, ni el original ni las filas se tocan y lo dice; después sí', async () => {
    await within(async (w, h) => {
      const { run, sources, sets } = await w.keep(h.a, [FOUR]);
      const [{ archive_key }] = await h.tx.import_sources.findMany({ where: { id: sources[0] } });
      for (const archive_status of ['pending', 'writing', 'failed', null]) {
        await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status } });
        const { data } = (await erase(w).expect(200)).body;
        expect(data).toMatchObject({ rows: 0, originals: 0, blocked: [{ archive_id: sets[0], rows: 2 }] });
        expect(data.unseen.open + data.unseen.failed).toBe(1);
        expect(w.bucket.liveKeys()).toContain(archive_key);
        expect(await found(w, sets[0], { document: LAURA })).toEqual([3, 5]);
      }
      await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status: 'complete' } });
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 2, originals: 1, blocked: [] });
      expect(w.bucket.versionsOf(archive_key!)).toEqual([]);
    });
  });

  it.each(['PutObjectCommand', 'ListObjectVersionsCommand'])('un corte de S3 (%s) a la mitad se termina al repetir', async (command) => {
    await within(async (w, h) => {
      await w.keep(h.a, [FOUR]);
      w.hooks.before = (name, input) => {
        if (name === command && String(input.Key ?? input.Prefix).includes('/tables/')) throw new Error('S3 down');
      };
      await erase(w).expect(503);
      w.hooks.before = undefined;
      await erase(w).expect(200);
      expect(saying(w, h.a, 'Laura', '52123456', '52.123.456')).toEqual([]);
      expect(stored(w, h.a).every(({ versions }) => versions === 1)).toBe(true);
    });
  });

  it('por partes: cada llamada sigue donde iba la anterior', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR, FOUR, FOUR]);
      w.people.budgetMs = 0;
      const seen: unknown[] = [];
      let rows = 0;
      for (let after: number | undefined, i = 0; i < 6; i += 1) {
        const { data } = (await erase(w, after === undefined ? {} : { after }).expect(200)).body;
        rows += data.rows;
        seen.push(data.next);
        if (data.next === null) break;
        after = data.next;
      }
      expect(seen).toEqual([...sets, null]);
      expect(rows).toBe(6);
      expect(saying(w, h.a, 'Laura')).toEqual([]);
    });
  });

  it('sus adjuntos: los de sus facturas y los que llevan su documento en el nombre', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      const zip = buildHandZip(['FV-1031.pdf', 'FV-1032.pdf', 'cedula 52123456.pdf', 'contrato.pdf'].map((name) => ({ name, data: Buffer.from(`%PDF-1.4\n${name}\n%%EOF`) })));
      const { data } = (await post(w, `/${sets[0]}/attachments/upload`, { file_name: 'a.zip', size_bytes: zip.length })).body;
      w.bucket.presignedPut(decodeURIComponent(new URL(data.upload_url).pathname.slice(1)), data.headers, zip);
      expect((await post(w, `/${sets[0]}/attachments`, { upload_id: data.upload_id })).body.data).toMatchObject({ saved: 4, unlinked: 2 });

      expect((await erase(w).expect(200)).body.data).toMatchObject({ attachments: 2, unseen: { unlinked: 1 } });
      const left = await h.tx.import_archive_attachments.findMany({ where: { archive_id: sets[0] }, orderBy: { id: 'asc' } });
      expect(left.map((a) => a.file_name)).toEqual(['FV-1031.pdf', 'contrato.pdf']);
      expect(saying(w, h.a, '%PDF')).toHaveLength(2);
      expect(saying(w, h.a, 'FV-1032', '52123456')).toEqual([]);
    });
  });

  it('un archivo sin encabezado, con la persona en el lugar de los títulos', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ table: SALES_TABLE, result: out, lines: [['52123456', 'Laura Gómez', 'Calle 1'], ['79555666', 'Pedro Ruiz', 'Calle 2']] }]);
      expect((await preview(w)).body.data).toMatchObject({ about: [{ archive_id: sets[0] }] });
      await erase(w).expect(200);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(1);
    });
  });

  it('eliminar un conjunto completo: filas, índice, versiones, adjuntos y Excel; el original, solo si se pide', async () => {
    await within(async (w, h) => {
      const { run, sources, sets } = await w.keep(h.a, [FOUR, FOUR]);
      const asked = (await post(w, `/${sets[0]}/export`, {}).expect(202)).body.data;
      await w.work([...w.queue.jobs.values()][0]);
      const drop = (set: number, body: Record<string, unknown>) => http(w).delete(`${BASE}/${set}`).send(body);
      await drop(sets[0], { typed_confirmation: 'sí' }).expect(422);

      expect((await drop(sets[0], { typed_confirmation: 'ELIMINAR' }).expect(200)).body.data).toMatchObject({ archive_id: sets[0], rows: 4, original_deleted: false });
      await http(w).get(`${BASE}/${sets[0]}`).expect(404);
      await http(w).get(`${BASE}/exports/${asked.export_id}/file`).expect(404);
      expect(await h.tx.import_archive_entries.count({ where: { archive_id: sets[0] } })).toBe(0);
      const keys = () => stored(w, h.a).map(({ key }) => key);
      expect(keys().filter((key) => key.includes(`/tables/${sources[0]}/`))).toEqual([]);
      expect(keys().filter((key) => key.endsWith(`/${sources[0]}`))).toHaveLength(1);
      expect(keys().filter((key) => key.includes(`/tables/${sources[1]}/`))).toHaveLength(1);

      // Its original is still there: the archive is not made again.
      await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status: 'pending' } });
      expect(await w.writer.execute({ id: run.id, store_id: h.a.store_id })).toBe('complete');
      expect(await h.tx.import_archives.count({ where: { source_id: sources[0] } })).toBe(0);

      expect((await drop(sets[1], { typed_confirmation: 'ELIMINAR', with_original: true }).expect(200)).body.data).toMatchObject({ original_deleted: true });
      expect(keys().filter((key) => key.includes(`/${sources[1]}`))).toEqual([]);
      expect(await w.audits('import.archive_set_deleted')).toHaveLength(2);
    });
  });

  it('un conjunto a medio guardar no se elimina', async () => {
    await within(async (w, h) => {
      const { run, sets } = await w.keep(h.a, [FOUR]);
      await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status: 'writing' } });
      await http(w).delete(`${BASE}/${sets[0]}`).send({ typed_confirmation: 'ELIMINAR' }).expect(409);
      expect(await h.tx.import_archives.count({ where: { id: sets[0] } })).toBe(1);
    });
  });

  it('solo con el permiso de borrar, solo en su tienda, uno a la vez y con la palabra', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      w.as(h.a, OWNER);
      await preview(w).expect(403);
      await erase(w).expect(403);
      await http(w).delete(`${BASE}/${sets[0]}`).send({ typed_confirmation: 'ELIMINAR' }).expect(403);
      for (const other of [h.b, h.c]) {
        w.as(other, DELETER);
        await http(w).delete(`${BASE}/${sets[0]}`).send({ typed_confirmation: 'ELIMINAR' }).expect(404);
        expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 0, sets: [], next: null });
      }
      w.as(h.a, DELETER);
      await erase(w, { typed_confirmation: 'borrar' }).expect(422);
      await preview(w, { document: 'Laura' }).expect(422);
      await w.lock.hold(h.a.store_id, async () => void (await erase(w).expect(409)));
      expect(await found(w, sets[0], { document: LAURA })).toEqual([3, 5]);
    });
  });
});
