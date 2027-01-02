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
import { importArchiveSecret, importDocumentHmac, importNumberHmac, importNumberToken } from '../import-archive-index';
import { DELETE, OWNER, PAYROLL, SALES, SALES_TABLE, archiveQueryWorld, type KeptSheet } from '../import-archive-query.world-spec';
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

/** Puts those files in a set as somebody does from the screen: name and content. */
async function attach(w: World, set: number, files: Record<string, string>): Promise<any> {
  const zip = buildHandZip(Object.entries(files).map(([name, text]) => ({ name, data: Buffer.from(`%PDF-1.4\n${text}\n%%EOF`) })));
  const { data } = (await post(w, `/${set}/attachments/upload`, { file_name: 'a.zip', size_bytes: zip.length })).body;
  w.bucket.presignedPut(decodeURIComponent(new URL(data.upload_url).pathname.slice(1)), data.headers, zip);
  return (await post(w, `/${set}/attachments`, { upload_id: data.upload_id }).expect(200)).body.data;
}
/** S3 fails there once the rows began to be written again: before, there is nothing half-way. */
function cut(w: World, command: string): void {
  let writing = false;
  w.hooks.before = (name, input) => {
    if (!String(input.Key ?? input.Prefix).includes('/tables/')) return;
    writing ||= name === 'PutObjectCommand';
    if (writing && name === command) throw new Error('S3 down');
  };
}
const sales = (...lines: string[][]): KeptSheet => ({ table: SALES_TABLE, result: out, lines });
const receipts = (...lines: string[][]): KeptSheet => ({ result: () => null, table: { unsupported_kind: 'historical_receipts' }, lines });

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
      // What the report of the migration keeps to know each record in another file (u6-13).
      await h.tx.$executeRawUnsafe(`UPDATE import_row_outcomes SET record = '{"own":{"k":["k1"],"p":"p1"},"said":{"receivables":"10"}}'::jsonb WHERE run_id = $1`, run.id);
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

      // And its fingerprints: the figures stay, the other rows too.
      const records = await h.tx.import_row_outcomes.findMany({ where: { run_id: run.id }, orderBy: { row_number: 'asc' }, select: { record: true } });
      expect(records.map((row: any) => row.record.own.k)).toEqual([['k1'], [], ['k1'], []]);
      expect(records.every((row: any) => row.record.said.receivables === '10' && (row.record.own.k.length > 0 || row.record.own.p === undefined))).toBe(true);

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
      cut(w, command);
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

  // ─── Corrección 1: lo de otros sigue y nada queda a medias ──────────────

  it.each([
    ['Cédula empleado', [['Factura', 'NIT cliente', 'Cliente', 'Total', 'Empleado', 'Cédula empleado'], ['FV-1', '79555666', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'], ['FV-2', '', 'Marta Díaz', '200', 'Laura Gómez', '52123456']]],
    ['Mensajero', [['DocNum', 'CardCode', 'CardName', 'DocTotal', 'Mensajero'], ['1', 'C79555666', 'Pedro Ruiz', '100', 'Laura Gómez 52123456'], ['2', 'C41222333', 'Marta Díaz', '200', 'Laura Gómez 52123456']]],
  ])('quien atendió no se lleva las ventas de los demás clientes (%s)', async (_column, lines) => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(...lines)]);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 2, names: [], sets: [{ archive_id: sets[0], rows: 0, mentions: 2 }] });
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 2 });
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([]);
      const rows = (await post(w, `/${sets[0]}/entries`, {})).body.data;
      expect(rows.map((e: any) => e.third_party)).toEqual(['Pedro Ruiz', 'Marta Díaz']);
    });
  });

  it('en una nómina el empleado sí es de quien es la fila', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ result: () => null, table: { unsupported_kind: 'historical_payroll' }, lines: [['Empleado', 'Cédula empleado', 'Sueldo'], ['Laura Gómez', '52123456', '1300000'], ['Pedro Ruiz', '79555666', '1500000']] }]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 1, mentions: 0, names: ['Laura Gómez'] });
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([2]);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(1);
    });
  });

  it('quien no puede ver nómina no lee de quién es ni de qué conjunto, y se borra igual', async () => {
    await within(async (w, h) => {
      await w.keep(h.a, [{ result: () => null, table: { unsupported_kind: 'historical_payroll', is_payroll: true }, lines: [['Empleado', 'Cédula empleado', 'Sueldo'], ['Laura Gómez', '52123456', '1300000']] }]);
      w.as(h.a, DELETER.filter((permission) => !PAYROLL.includes(permission)));
      const seen = (await preview(w).expect(200)).body.data;
      expect(seen).toMatchObject({ rows: 1, names: [], sets: [{ archive_id: null, import_number: null, rows: 1 }] });
      expect(JSON.stringify(seen)).not.toMatch(/n[óo]mina|empleado|Laura/i);
      await erase(w).expect(200);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
    });
  });

  it('el mismo PDF con dos nombres no impide el borrado', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      expect(await attach(w, sets[0], { 'FV-1032.pdf': 'Laura', 'Factura FV-1032.pdf': 'Laura' })).toMatchObject({ linked: 2 });
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 2, attachments: 2, originals: 1 });
      expect(saying(w, h.a, 'Laura', '52123456', '52.123.456', '%PDF')).toEqual([]);
      expect(await h.tx.import_archive_attachments.count({ where: { store_id: h.a.store_id } })).toBe(0);
    });
  });

  it('el original solo se toca con lo demás confirmado, y si se corta ahí se termina después', async () => {
    await within(async (w, h) => {
      const { sources, sets } = await w.keep(h.a, [FOUR]);
      const [{ archive_key }] = await h.tx.import_sources.findMany({ where: { id: sources[0] } });
      const transaction = jest.spyOn((w.people as any).repo, 'erase').mockRejectedValueOnce(new Error('Postgres down'));
      await erase(w).expect(503);
      expect(w.bucket.liveKeys()).toContain(archive_key);
      expect(await found(w, sets[0], { document: LAURA })).toEqual([3, 5]);
      transaction.mockRestore();

      w.hooks.before = (name, input) => {
        if (name === 'ListObjectVersionsCommand' && String(input.Prefix) === archive_key) throw new Error('S3 down');
      };
      await erase(w).expect(503);
      w.hooks.before = undefined;
      expect(w.bucket.liveKeys()).toContain(archive_key);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ unfinished: [{ archive_id: sets[0] }] });
      await erase(w).expect(200);
      expect(w.bucket.versionsOf(archive_key!)).toEqual([]);
      expect(saying(w, h.a, 'Laura', '52123456', '52.123.456')).toEqual([]);
      expect((await preview(w)).body.data).toMatchObject({ rows: 0, unfinished: [] });
    });
  });

  it.each(['PutObjectCommand', 'ListObjectVersionsCommand'])('tras un corte (%s) la vista previa dice que falta terminar', async (command) => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [FOUR]);
      cut(w, command);
      await erase(w).expect(503);
      w.hooks.before = undefined;
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, unfinished: [{ archive_id: sets[0] }] });
      await erase(w).expect(200);
      expect((await preview(w).expect(200)).body.data.unfinished).toEqual([]);
    });
  });

  it('el PDF de su factura subido en la hoja de productos también se va; el de otra importación se avisa', async () => {
    await within(async (w, h) => {
      const bills = sales(SALES, ['FV-1', '2025-01-02', '52123456', 'Laura Gómez', '100', 'Ana'], ['FV-2', '2025-01-02', '79555666', 'Pedro Ruiz', '100', 'Ana']);
      const items = sales(['Factura', 'Producto', 'Cantidad'], ['FV-1', 'Mesa', '1'], ['FV-2', 'Silla', '2']);
      const { sets } = await w.keep(h.a, [bills, items]);
      const { sets: later } = await w.keep(h.a, [items]);
      await attach(w, sets[1], { 'FV-1.pdf': 'factura de Laura', 'FV-2.pdf': 'factura de Pedro' });
      await attach(w, later[0], { 'FV-1.pdf': 'otra factura' });
      const expected = { rows: 1, attachments: 1, kept: [{ archive_id: later[0], file_name: 'FV-1.pdf' }] };
      expect((await preview(w).expect(200)).body.data).toMatchObject(expected);
      expect((await erase(w).expect(200)).body.data).toMatchObject(expected);
      expect(saying(w, h.a, 'factura de Laura')).toEqual([]);
      expect(saying(w, h.a, 'factura de Pedro')).toHaveLength(1);
      expect(saying(w, h.a, 'otra factura')).toHaveLength(1);
    });
  });

  it('el comprobante que también es de otra persona no se borra, y lo dice', async () => {
    await within(async (w, h) => {
      const lines = [['DocNum', 'CardCode', 'CardName', 'DocTotal'], ['CE-7', 'C52123456', 'Laura Gómez', '100'], ['CE-7', 'C79555666', 'Pedro Ruiz', '200'], ['CE-8', 'C52123456', 'Laura Gómez', '100']];
      const { sets } = await w.keep(h.a, [receipts(...lines)]);
      // With two people in it, it is not linked by itself.
      expect(await attach(w, sets[0], { 'CE-7.pdf': 'los dos', 'CE-8.pdf': 'solo ella' })).toMatchObject({ linked: 1, unlinked: 1 });
      // One that was linked when it was of one alone.
      await h.tx.import_archive_attachments.updateMany({ where: { archive_id: sets[0], file_name: 'CE-7.pdf' }, data: { document_number: 'CE-7' } });
      const expected = { rows: 2, attachments: 1, kept: [{ archive_id: sets[0], file_name: 'CE-7.pdf' }] };
      expect((await preview(w).expect(200)).body.data).toMatchObject(expected);
      expect((await erase(w).expect(200)).body.data).toMatchObject(expected);
      expect(saying(w, h.a, 'los dos')).toHaveLength(1);
      expect(saying(w, h.a, 'solo ella')).toEqual([]);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(1);
    });
  });

  it('la misma cifra como número de factura o código de producto no se toca, y se avisa', async () => {
    await within(async (w, h) => {
      const { sources, sets } = await w.keep(h.a, [
        sales(['Factura', 'Cliente', 'Total'], ['52123456', 'Pedro Ruiz', '100']),
        { result: () => null, table: { unsupported_kind: 'historical_other' }, lines: [['Codigo', 'Nombre', 'Precio'], ['52123456', 'Mesa roble', '100']] },
      ]);
      const expected = { rows: 0, mentions: 0, originals: 0, names: [], same_figure: [{ archive_id: sets[0], rows: 1 }, { archive_id: sets[1], rows: 1 }] };
      expect((await preview(w).expect(200)).body.data).toMatchObject(expected);
      expect((await erase(w).expect(200)).body.data).toMatchObject(expected);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(2);
      expect(saying(w, h.a, 'Mesa roble')).toHaveLength(2);
      expect(await h.tx.import_sources.count({ where: { id: { in: sources }, archive_deleted_at: null } })).toBe(2);
    });
  });

  it('por partes, cada original y cada documento dicen cuál es, para contarlos una vez', async () => {
    await within(async (w, h) => {
      const { sources } = await w.keep(h.a, [FOUR, FOUR]);
      const { data } = (await preview(w).expect(200)).body;
      expect(data).toMatchObject({ originals: 2, original_ids: sources, attachment_ids: [] });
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

  // ─── Corrección 2 ───────────────────────────────────────────────────────

  it('un oficio que nadie conoce no se lleva las ventas de los demás clientes', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(['Factura', 'Fecha', 'Cliente', 'Total', 'Estilista', 'Cédula estilista'], ['FV-1', '2025-01-02', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'], ['FV-2', '2025-01-02', 'Marta Díaz', '200', 'Laura Gómez', '52123456'])]);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 2, names: [], doubtful: [] });
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 2 });
      expect(await found(w, sets[0], { name: 'Pedro Ruiz' })).toEqual([2]);
      expect(await found(w, sets[0], { number: 'FV-2' })).toEqual([3]);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
    });
  });

  it('quien paga por otro: se van su documento y su nombre, y buscarla da 0', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [receipts(['Recibo', 'Pagador', 'Cédula pagador', 'Estudiante', 'Documento estudiante'], ['RC-1', 'Laura Gómez', '52123456', 'Pedro Ruiz', '79555666'])]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 1 });
      expect(await found(w, sets[0], { name: 'Laura Gómez' })).toEqual([]);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(1);
    });
  });

  it('«Nro documento» de una factura no es la cédula de nadie: no se toca, y se avisa', async () => {
    await within(async (w, h) => {
      const { sources, sets } = await w.keep(h.a, [sales(['Tipo', 'Nro documento', 'Cliente'], ['FV', '52123456', 'Pedro Ruiz'])]);
      const { data } = (await erase(w).expect(200)).body;
      expect(data).toMatchObject({ rows: 0, mentions: 0, originals: 0, names: [], doubtful: [{ archive_id: sets[0], rows: 1, names: ['Pedro Ruiz'] }] });
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(2);
      expect(await h.tx.import_sources.count({ where: { id: { in: sources }, archive_deleted_at: null } })).toBe(1);
    });
  });

  it('una lista con «RUC»: la fila es de la persona y se va entera', async () => {
    await within(async (w, h) => {
      await w.keep(h.a, [receipts(['RUC', 'Nombre', 'Telefono', 'Correo'], ['52123456', 'Laura Gómez', '3001112233', 'laura@x.co'], ['79555666', 'Pedro Ruiz', '3009998877', 'pedro@x.co'])]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 1, mentions: 0, names: ['Laura Gómez'] });
      expect(saying(w, h.a, 'Laura', '3001112233', 'laura@x.co', '52123456')).toEqual([]);
      expect(saying(w, h.a, 'pedro@x.co')).toHaveLength(1);
    });
  });

  it('el mismo número con otra persona sin documento no se borra; la fila de ella sin documento se ofrece', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(['Factura', 'Cedula', 'Nombre', 'Producto', 'Total'], ['CE-7', '52123456', 'Laura Gomez', 'Mesa', '100'], ['CE-7', '', 'Pedro Ruiz', 'Silla', '50'], ['CE-8', '', 'Laura Gomez', 'Banco', '70'])]);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 1, same_invoice: 0, names: ['Laura Gomez'], doubtful: [{ archive_id: sets[0], rows: 1, names: [] }] });
      const body = { names: ['Laura Gomez'] };
      expect((await erase(w, body).expect(200)).body.data).toMatchObject({ rows: 2, same_name: 1 });
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([2, 4]);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(1);
      expect(saying(w, h.a, 'Laura')).toEqual([]);
    });
  });

  it('su cédula bajo «Número», sin NIT: al borrarla tampoco queda su huella, y la venta de otro sigue (QUI-1471, r15)', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(['Número', 'Fecha', 'Cliente', 'Total'], [LAURA, '2025-04-15', 'Laura Gómez', '100'], ['10234', '2025-04-16', 'Pedro Ruiz', '200'])]);
      expect(await found(w, sets[0], { number: LAURA })).toEqual([2]);
      await erase(w, { names: ['Laura Gómez'] }).expect(200);
      expect(await found(w, sets[0], { number: LAURA })).toEqual([]);
      expect(await found(w, sets[0], { number: '10234' })).toEqual([3]);
      expect(saying(w, h.a, LAURA, 'Laura')).toEqual([]);
      const marks = [importNumberHmac(importArchiveSecret()!, h.a.store_id, LAURA)!, importDocumentHmac(importArchiveSecret()!, h.a.store_id, LAURA)!];
      expect(await h.tx.import_archive_entries.count({ where: { store_id: h.a.store_id, document_hmac: { in: marks } } })).toBe(0);
    });
  });

  it('su cédula bajo «Documento», junto a quien atendió y al NIT de la empresa: al borrarla no queda su huella, y el número de otra venta sigue (QUI-1471, r20)', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [
        sales(['Factura', 'NIT', 'Cliente', 'Total', 'Vendedor', 'Documento'], ['FV-1', '900123456', 'Acme SAS', '100', 'Laura Gomez', `CC ${LAURA}`], ['FV-2', '900123456', 'Acme SAS', '200', 'Pedro Ruiz', '10452']),
      ]);
      const token = (number: string) => importNumberToken(importNumberHmac(importArchiveSecret()!, h.a.store_id, number)!);
      const marked = (number: string) => h.tx.import_archive_entries.count({ where: { store_id: h.a.store_id, name_hmacs: { has: token(number) } } });
      expect(await marked(`CC ${LAURA}`)).toBe(1);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 1 });
      expect(await marked(`CC ${LAURA}`)).toBe(0);
      expect(await marked('10452')).toBe(1);
      expect(await found(w, sets[0], { number: '10452' })).toEqual([3]);
      expect(await found(w, sets[0], { name: 'acme' })).toEqual([2, 3]);
    });
  });

  it('en la duda solo se va el documento, y se pregunta de quién es la fila antes de borrarlo', async () => {
    await within(async (w, h) => {
      const list = receipts(['Nombre', 'Telefono', 'Vendedor', 'Cedula'], ['Laura Gomez', '3001112233', 'Ana', '52123456'], ['Pedro Ruiz', '3009998877', 'Ana', '79555666']);
      await w.keep(h.a, [list]);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 1, names: [], doubtful: [{ rows: 1, names: ['Laura Gomez', 'Ana'] }] });
      expect((await preview(w, { names: ['Laura Gomez'] })).body.data).toMatchObject({ rows: 1, mentions: 0, doubtful: [] });
      expect((await erase(w, { names: ['Laura Gomez'] }).expect(200)).body.data).toMatchObject({ rows: 1 });
      expect(saying(w, h.a, 'Laura', '3001112233')).toEqual([]);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(1);
    });
  });

  it('clienta sin documento y vendedora con él en la misma fila: con el nombre confirmado se va entera', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(['Factura', 'NIT cliente', 'Cliente', 'Total', 'Vendedor', 'Cédula vendedor'], ['FV-1', '', 'Laura Gomez', '100', 'Laura Gomez', '52123456'], ['FV-2', '79555666', 'Pedro Ruiz', '100', 'Laura Gomez', '52123456'])]);
      expect((await erase(w, { names: ['Laura Gomez'] }).expect(200)).body.data).toMatchObject({ rows: 1, same_name: 1, mentions: 1 });
      expect(await found(w, sets[0], { name: 'Laura Gomez' })).toEqual([]);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
    });
  });

  it('el código con el que la llamaba el otro sistema se dice, y sus ventas con solo ese código no se tocan', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [
        receipts(['Codigo', 'Cedula', 'Nombre', 'Telefono'], ['CLI-1045', '52123456', 'Laura Gomez', '3001112233']),
        sales(['Factura', 'Codigo cliente', 'Total'], ['FV-1', 'CLI-1045', '100']),
      ]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 1, codes: ['CLI-1045'] });
      expect(await found(w, sets[1], { number: 'FV-1' })).toEqual([2]);
    });
  });

  it('una hoja eliminada antes, con el original guardado: avisa que nadie puede mirar ahí', async () => {
    await within(async (w, h) => {
      const items = sales(['Factura', 'Producto', 'Cantidad'], ['FV-2', 'Silla', '2']);
      const { sources, sets } = await w.keep(h.a, [FOUR, items]);
      // The other sheet of the same workbook.
      await h.tx.import_archives.updateMany({ where: { id: sets[1], store_id: h.a.store_id }, data: { source_id: sources[0], table_key: 's2' } });
      await h.tx.import_sources.updateMany({ where: { id: sources[1], store_id: h.a.store_id }, data: { archived_at: null, archive_key: null } });
      expect((await preview(w)).body.data.unseen).toMatchObject({ unread: 0 });
      await http(w).delete(`${BASE}/${sets[0]}`).send({ typed_confirmation: 'ELIMINAR' }).expect(200);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, originals: 0, unseen: { unread: 1 } });
      // The other sheet may still be written.
      const [source] = await h.tx.import_sources.findMany({ where: { id: sources[0] } });
      expect(source).toMatchObject({ archive_tables_deleted_at: null, archive_deleted_at: null });
      expect(source.archive_rows_deleted_at).not.toBeNull();
    });
  });

  it('un archivo cuya única línea es de la persona no tiene filas: avisa que no se pudo mirar', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(['52123456', 'Laura Gómez', 'Calle 1'])]);
      expect(sets).toEqual([]);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, unseen: { unread: 1 } });
    });
  });

  it('una versión anterior de un trozo, sin que nadie borrara nada, no es un borrado cortado', async () => {
    await within(async (w, h) => {
      await w.keep(h.a, [FOUR]);
      const key = w.bucket.liveKeys().find((one) => one.includes('/tables/'))!;
      w.bucket.seed(key, w.bucket.versionsOf(key)[0].body!, 'application/gzip');
      expect(w.bucket.versionsOf(key)).toHaveLength(2);
      expect((await preview(w, { document: '41999888' }).expect(200)).body.data).toMatchObject({ rows: 0, unfinished: [] });
    });
  });

  it('el nombre del archivo con su documento también se cambia', async () => {
    await within(async (w, h) => {
      const { sources } = await w.keep(h.a, [FOUR]);
      await h.tx.import_sources.updateMany({ where: { id: sources[0], store_id: h.a.store_id }, data: { file_name: 'Laura 52123456.csv' } });
      expect((await preview(w)).body.data.about).toHaveLength(1);
      await erase(w).expect(200);
      expect((await h.tx.import_sources.findMany({ where: { id: sources[0] } }))[0].file_name).toBe('Dato eliminado a solicitud');
      expect((await preview(w)).body.data).toMatchObject({ rows: 0, about: [], unfinished: [] });
    });
  });

  it('si el archivo vuelve a estar en espera a la mitad, el original queda marcado y se dice', async () => {
    await within(async (w, h) => {
      const { run, sources, sets } = await w.keep(h.a, [FOUR]);
      const repo = (w.people as any).repo;
      const real = repo.erase.bind(repo);
      jest.spyOn(repo, 'erase').mockImplementationOnce(async (...args: unknown[]) => {
        await real(...args);
        await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status: 'failed' } });
      });
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 2, originals: 0, unfinished: [{ archive_id: sets[0] }] });
      expect((await h.tx.import_sources.findMany({ where: { id: sources[0] } }))[0].archive_deleted_at).toBeNull();
      await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status: 'complete' } });
      await erase(w).expect(200);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
    });
  });

  // ─── Corrección 3 ───────────────────────────────────────────────────────

  it('quien atendió, con un solo nombre, no se lleva las ventas de los clientes', async () => {
    await within(async (w, h) => {
      const said = ['Laura', 'Laura G.', 'LG', ''];
      const lines = said.map((who, i) => [`FV-${i + 1}`, '2025-01-02', i % 2 ? 'Marta Díaz' : 'Pedro Ruiz', who, '52123456', '100']);
      const { sets } = await w.keep(h.a, [sales(['Factura', 'Fecha', 'Cliente', 'Estilista', 'Cédula', 'Total'], ...lines)]);
      const { data } = (await preview(w).expect(200)).body;
      expect(data).toMatchObject({ rows: 0, mentions: 4, names: [], doubtful: [{ archive_id: sets[0], rows: 4 }] });
      expect([...data.doubtful[0].names].sort()).toEqual(['LG', 'Laura', 'Marta Díaz', 'Pedro Ruiz']);
      // Said that she is «Laura» and «LG»: only their own cells go.
      expect((await erase(w, { names: ['Laura', 'LG'] }).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 4 });
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([]);
      expect(await found(w, sets[0], { name: 'Pedro Ruiz' })).toEqual([2, 4]);
      expect(await found(w, sets[0], { name: 'Marta Díaz' })).toEqual([3, 5]);
      expect(saying(w, h.a, 'Laura', '"LG"', '52123456')).toEqual([]);
    });
  });

  it.each([
    ['Cliente · Vendedor · Cédula', ['Factura', 'Fecha', 'Cliente', 'Vendedor', 'Cédula', 'Total'], (client: string, id: string, n: string) => [n, '2025-01-02', client, 'Ana Paz', id, '100']],
    ['Vendedor · Cédula · Cliente', ['Factura', 'Fecha', 'Vendedor', 'Cédula', 'Cliente', 'Telefono', 'Total'], (client: string, id: string, n: string) => [n, '2025-01-02', 'Ana Paz', id, client, '3001112233', '100']],
  ] as [string, string[], (...of: string[]) => string[]][])('la venta de la persona, con quien la atendió al lado (%s), se pregunta y se va con su nombre', async (_order, columns, line) => {
    await within(async (w, h) => {
      const sheet = sales(columns, line('Laura Gomez', '52123456', 'FV-1'), line('Pedro Ruiz', '79555666', 'FV-2'));
      const { sets } = await w.keep(h.a, [sheet]);
      expect(await found(w, sets[0], { document: LAURA })).toEqual([2]);
      const { data } = (await preview(w).expect(200)).body;
      expect(data).toMatchObject({ rows: 0, mentions: 1, doubtful: [{ archive_id: sets[0], rows: 1, names: ['Laura Gomez', 'Ana Paz'] }] });
      expect((await preview(w, { names: ['Laura Gomez'] })).body.data).toMatchObject({ rows: 1, mentions: 0, doubtful: [] });
      expect((await erase(w, { names: ['Laura Gomez'] }).expect(200)).body.data).toMatchObject({ rows: 1, doubtful: [] });
      for (const filter of [{ document: LAURA }, { name: 'Laura Gomez' }, { number: 'FV-1' }]) expect(await found(w, sets[0], filter)).toEqual([]);
      expect(await found(w, sets[0], { total_min: 100, total_max: 100 })).toEqual([3]);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
      // Whoever served them is somebody else and keeps their sale.
      expect(saying(w, h.a, 'Ana Paz')).toHaveLength(1);
    });
  });

  it('sin confirmar de quién es, solo se va el documento: el vendedor sigue', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(['Factura', 'Cliente', 'Vendedor', 'Cédula', 'Total'], ['FV-1', 'Laura Gomez', 'Ana Paz', '52123456', '100'])]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 1, doubtful: [{ rows: 1, names: ['Laura Gomez', 'Ana Paz'] }] });
      const row = (await http(w).get(`${BASE}/${sets[0]}/entries/2`)).body.data;
      expect(row.columns.map((c: any) => c.value)).toEqual(['FV-1', 'Laura Gomez', 'Ana Paz', 'Dato eliminado a solicitud', '100']);
    });
  });

  it.each([
    ['Usuario', ['Usuario', 'Cédula', 'Dirección', 'Teléfono', 'Correo'], ['Laura Gomez', '52123456', 'Cra 7 1-23', '3001112233', 'laura@x.co'], ['Pedro Ruiz', '79555666', 'Calle 1', '3009998877', 'pedro@x.co']],
    ['Dueño', ['Mascota', 'Dueño', 'Cédula dueño', 'Teléfono', 'Correo'], ['Firulais', 'Laura Gomez', '52123456', '3001112233', 'laura@x.co'], ['Luna', 'Pedro Ruiz', '79555666', '3009998877', 'pedro@x.co']],
  ])('en una lista donde es la única persona (%s) no queda su contacto', async (_who, ...lines) => {
    await within(async (w, h) => {
      await w.keep(h.a, [receipts(...lines)]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 1, mentions: 0, names: ['Laura Gomez'] });
      expect(saying(w, h.a, 'Laura', 'laura@x.co', '3001112233', 'Cra 7', 'Firulais', '52123456')).toEqual([]);
      expect(saying(w, h.a, 'pedro@x.co')).toHaveLength(1);
    });
  });

  it('un PDF con su documento en datos que no la tienen: se va el PDF y el original de los demás sigue', async () => {
    await within(async (w, h) => {
      const { run, sources, sets } = await w.keep(h.a, [sales(SALES, ['FV-1', '2025-01-02', '79555666', 'Pedro Ruiz', '100', 'Ana'])]);
      const [{ archive_key }] = await h.tx.import_sources.findMany({ where: { id: sources[0] } });
      for (const archive_status of ['complete', 'failed']) {
        await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status: 'complete' } });
        await attach(w, sets[0], { '52123456.pdf': 'cédula de Laura' });
        await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status } });
        const expected = { rows: 0, mentions: 0, attachments: 1, originals: 0, blocked: [], unfinished: [] };
        expect((await preview(w).expect(200)).body.data).toMatchObject(expected);
        expect((await erase(w).expect(200)).body.data).toMatchObject(expected);
        expect(saying(w, h.a, 'cédula de Laura')).toEqual([]);
        expect(w.bucket.liveKeys()).toContain(archive_key);
        expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(2);
      }
      expect((await h.tx.import_sources.findMany({ where: { id: sources[0] } }))[0].archive_deleted_at).toBeNull();
    });
  });

  it('con sus filas en espera, el PDF con su documento no espera', async () => {
    await within(async (w, h) => {
      const { run, sets } = await w.keep(h.a, [FOUR]);
      await attach(w, sets[0], { '52123456.pdf': 'cédula de Laura' });
      await h.tx.import_runs.updateMany({ where: { id: run.id }, data: { archive_status: 'failed' } });
      const expected = { rows: 0, attachments: 1, originals: 0, blocked: [{ archive_id: sets[0], rows: 2 }] };
      expect((await preview(w).expect(200)).body.data).toMatchObject(expected);
      expect((await erase(w).expect(200)).body.data).toMatchObject(expected);
      expect(saying(w, h.a, 'cédula de Laura')).toEqual([]);
      expect(await found(w, sets[0], { document: LAURA })).toEqual([3, 5]);
    });
  });

  it.each([
    ['otro día, con el consecutivo reiniciado', ['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total'], ['1032', '2023-01-02', '52123456', 'Laura Gomez', '100'], ['1032', '2023-01-02', '', '', '50'], ['1032', '2025-08-09', '', '', '999']],
    ['otro prefijo, en su columna', ['Prefijo', 'Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total'], ['A', '1032', '2025-01-02', '52123456', 'Laura Gomez', '100'], ['A', '1032', '2025-01-02', '', '', '50'], ['B', '1032', '2025-01-02', '', '', '999']],
  ])('el mismo número de %s es otra venta: no se borra y se avisa', async (_what, ...lines) => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(...lines)]);
      await attach(w, sets[0], { '1032.pdf': 'alguna de las dos' });
      await h.tx.import_archive_attachments.updateMany({ where: { archive_id: sets[0] }, data: { document_number: '1032' } });
      const expected = { rows: 2, by_index: 1, same_invoice: 1, attachments: 0, kept: [{ file_name: '1032.pdf' }], doubtful: [{ archive_id: sets[0], rows: 1, names: [] }] };
      expect((await preview(w).expect(200)).body.data).toMatchObject(expected);
      expect((await erase(w).expect(200)).body.data).toMatchObject(expected);
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([2, 3]);
      expect(await found(w, sets[0], { total_min: 999, total_max: 999 })).toEqual([4]);
      expect(saying(w, h.a, '999')).toHaveLength(1);
    });
  });

  it('una fila en duda que queda deja de salir al buscar el documento', async () => {
    await within(async (w, h) => {
      const { sources, sets } = await w.keep(h.a, [sales(['Fecha', 'Cliente', 'Documento', 'Total'], ['2025-01-02', 'Laura Gomez', '52123456', '100'])]);
      expect(await found(w, sets[0], { document: LAURA })).toEqual([2]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 0, originals: 0, doubtful: [{ rows: 1, names: ['Laura Gomez'] }] });
      expect(await found(w, sets[0], { document: LAURA })).toEqual([]);
      expect(await h.tx.import_sources.count({ where: { id: { in: sources }, archive_deleted_at: null } })).toBe(1);
      // It is still asked about.
      expect((await preview(w)).body.data).toMatchObject({ doubtful: [{ rows: 1, names: ['Laura Gomez'] }] });
    });
  });

  it('tras un corte, la auditoría dice cuántas filas se borraron', async () => {
    await within(async (w, h) => {
      await w.keep(h.a, [FOUR]);
      cut(w, 'PutObjectCommand');
      await erase(w).expect(503);
      w.hooks.before = undefined;
      const [log] = await w.audits('import.archive_person_erased');
      expect((log as any).metadata).toMatchObject({ by_index: 2 });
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

  // ─── Lista cerrada, ronda 1 ─────────────────────────────────────────────

  it.each([
    ['Proveedor · NIT', ['Factura', 'Fecha', 'Proveedor', 'NIT', 'Total'], ['FC-1', '2025-01-02', 'Laura Gomez', '52123456', '100'], ['FC-2', '2025-01-02', 'Pedro Ruiz', '79555666', '200']],
    ['Código · Cliente, en una lista', ['Código', 'Cliente', 'Teléfono', 'Dirección'], ['52123456', 'Laura Gomez', '3001112233', 'Calle 1'], ['79555666', 'Pedro Ruiz', '3009998877', 'Calle 2']],
  ])('%s: la fila de la persona se va entera y la del otro sigue', async (_what, ...lines) => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(...lines)]);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 1, mentions: 0, names: ['Laura Gomez'], doubtful: [] });
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 1, mentions: 0 });
      expect(await found(w, sets[0], { name: 'Laura Gomez' })).toEqual([]);
      expect(await found(w, sets[0], { name: 'Pedro Ruiz' })).toEqual([3]);
      expect(saying(w, h.a, 'Laura', '52123456', '3001112233')).toEqual([]);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(1);
    });
  });

  it('proveedora con «NIT» y otro comprador: se van su nombre y su documento, y el comprador sigue', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(['Factura', 'Proveedor', 'NIT', 'Total', 'Comprador'], ['FC-1', 'Laura Gomez', '52123456', '100', 'Ana Paz'])]);
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 1, doubtful: [] });
      expect(await found(w, sets[0], { name: 'Laura Gomez' })).toEqual([]);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
      expect(saying(w, h.a, 'Ana Paz')).toHaveLength(1);
    });
  });

  it.each([
    ['Estilista · Total · Cédula', ['Factura', 'Fecha', 'Cliente', 'Estilista', 'Total', 'Cédula']],
    ['Barbero · Servicio · Cédula', ['Factura', 'Fecha', 'Cliente', 'Barbero', 'Servicio', 'Cédula']],
  ])('un oficio desconocido con una columna en medio (%s) no se lleva las ventas de los clientes', async (_what, columns) => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(columns, ['FV-1', '2025-01-02', 'Pedro Ruiz', 'Laura Gomez', '100', '52123456'], ['FV-2', '2025-01-02', 'Marta Diaz', 'Laura Gomez', '200', '52123456'])]);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 2, doubtful: [{ rows: 2, names: ['Pedro Ruiz', 'Laura Gomez', 'Marta Diaz'] }] });
      expect((await erase(w, { names: ['Laura Gomez'] }).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 2, doubtful: [] });
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([]);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
      expect(saying(w, h.a, 'Pedro Ruiz')).toHaveLength(1);
      expect(saying(w, h.a, 'Marta Diaz')).toHaveLength(1);
    });
  });

  it.each([['Observaciones', 'cc 52123456'], ['Correo', '52123456@x.co']])('su documento en «%s» de su propia venta: se avisa, y con su nombre se va entera', async (header, said) => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(['Factura', 'Fecha', 'Cliente', header, 'Total'], ['FV-1', '2025-01-02', 'Laura Gomez', said, '100'], ['FV-2', '2025-01-03', 'Pedro Ruiz', '', '200'])]);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, mentions: 1, doubtful: [{ archive_id: sets[0], rows: 1, names: ['Laura Gomez'], unnamed: 0 }] });
      expect((await erase(w, { names: ['Laura Gomez'] }).expect(200)).body.data).toMatchObject({ rows: 1, mentions: 0, doubtful: [] });
      for (const filter of [{ name: 'Laura Gomez' }, { number: 'FV-1' }, { total_min: 100, total_max: 100 }]) expect(await found(w, sets[0], filter)).toEqual([]);
      expect(saying(w, h.a, 'Laura', '52123456')).toEqual([]);
      expect(await found(w, sets[0], { number: 'FV-2' })).toEqual([3]);
    });
  });

  it.each(['Cliente', 'Nombre'])('«Codigo · %s · Saldo»: se ofrece el nombre, y al confirmarlo solo se va la fila con su documento', async (header) => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [receipts(['Codigo', header, 'Saldo'], ['52123456', 'Laura Gomez', '100'], ['79555666', 'Laura Gomez', '200'], ['41222333', 'Pedro Ruiz', '300'])]);
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, same_figure: [{ archive_id: sets[0], rows: 1, names: ['Laura Gomez'], unnamed: 0 }] });
      expect((await erase(w, { names: ['Laura Gomez'] }).expect(200)).body.data).toMatchObject({ rows: 1, same_figure: [] });
      // Another person called the same, with a code of their own.
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([2]);
      expect(saying(w, h.a, '52123456')).toEqual([]);
      expect(saying(w, h.a, '79555666')).toHaveLength(1);
    });
  });

  it('filas con su documento y ningún nombre: se confirman por conjunto, y solo ellas se van', async () => {
    await within(async (w, h) => {
      const lines = [['Fecha', 'Documento', 'Total'], ['2025-01-02', '52123456', '100'], ['2025-01-03', '79555666', '200']];
      const { sets } = await w.keep(h.a, [sales(...lines), sales(...lines)]);
      const asked = { rows: 1, names: [], unnamed: 1, unnamed_rows: [2] };
      expect((await preview(w).expect(200)).body.data).toMatchObject({ rows: 0, doubtful: [{ archive_id: sets[0], ...asked }, { archive_id: sets[1], ...asked }] });
      expect((await preview(w, { sets: [sets[0]] }).expect(200)).body.data).toMatchObject({ rows: 1, originals: 1, doubtful: [{ archive_id: sets[1] }] });
      // Also after a first deletion that did not confirm them.
      await erase(w).expect(200);
      expect((await erase(w, { sets: [sets[0]] }).expect(200)).body.data).toMatchObject({ rows: 1 });
      expect(await found(w, sets[0], { state: 'erased' })).toEqual([2]);
      expect(await found(w, sets[1], { state: 'erased' })).toEqual([]);
      // The rows and the original of the other set.
      expect(saying(w, h.a, '52123456')).toHaveLength(2);
      expect(await found(w, sets[0], { document: '79555666' })).toEqual([3]);
      // Another store cannot say it of these.
      w.as(h.b, DELETER);
      expect((await erase(w, { sets: [sets[1]] }).expect(200)).body.data).toMatchObject({ rows: 0 });
      expect(saying(w, h.a, '52123456')).toHaveLength(2);
      await erase(w, { sets: ['x'] }).expect(400);
    });
  });

  it('dice dónde más está su nombre sin documento, y qué otra hoja trae líneas de sus facturas', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [
        sales(SALES, ['FV-1', '2025-01-02', '52123456', 'Laura Gomez', '100', 'Ana'], ['FV-2', '2025-01-02', '79555666', 'Pedro Ruiz', '100', 'GÓMEZ Laura']),
        sales(['Factura', 'Producto', 'Cantidad'], ['FV-1', 'Mesa', '1'], ['FV-2', 'Silla', '2']),
      ]);
      const { data } = (await preview(w).expect(200)).body;
      expect(data).toMatchObject({ rows: 1, called: [], same_number: [{ archive_id: sets[1], rows: 1 }] });
      expect((await preview(w, { names: data.names })).body.data).toMatchObject({ rows: 1, called: [{ archive_id: sets[0], rows: 1 }] });
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 1, same_number: [{ archive_id: sets[1], rows: 1 }] });
      expect(await found(w, sets[1], { number: 'FV-1' })).toEqual([2]);
    });
  });

  it('una importación sin confirmar se avisa, porque puede traerla de nuevo', async () => {
    await within(async (w, h) => {
      await h.tx.import_runs.updateMany({ where: { store_id: h.a.store_id }, data: { status: 'cancelled' } });
      expect((await preview(w).expect(200)).body.data.unseen).toMatchObject({ reviewing: 0 });
      await h.createRun(h.a, { status: 'needs_input' });
      await h.createRun(h.b, { status: 'needs_input' });
      expect((await preview(w).expect(200)).body.data.unseen).toMatchObject({ reviewing: 1 });
    });
  });

  it('el PDF de una factura con Ñ o tilde en su prefijo se halla al borrar', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [sales(SALES, ['FÑ-10', '2025-01-02', '52123456', 'Laura Gomez', '100', 'Ana'])]);
      expect(await attach(w, sets[0], { 'FÑ-10.pdf': 'factura de Laura' })).toMatchObject({ linked: 1 });
      expect((await erase(w).expect(200)).body.data).toMatchObject({ rows: 1, attachments: 1 });
      expect(saying(w, h.a, 'factura de Laura')).toEqual([]);
    });
  });
});
