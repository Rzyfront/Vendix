/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the services only need `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Workbook, ValueType } from 'exceljs';
import * as request from 'supertest';
import { RequestContextService } from '@common/context/request-context.service';
import { closeTwoStoreHarness, describeTwoStores, withTwoStores, type TwoStoreHarness } from '../../../../../test/imports/two-store.harness';
import { SETTLED_PAYROLL } from '../classify/cascade/signatures';
import { importArchiveExportKey } from './import-archive-export.service';
import { EXPORT, OWNER, PAYROLL, READ, SALES, SALES_TABLE, archiveQueryWorld } from './import-archive-query.world-spec';
import { importArchiveChunkKey } from './import-archive-writer.service';

/**
 * u6-04 · descargar en Excel el archivo histórico (odd/tasks/
 * importador-universal.md §18.2, §18.5; D21, S25, S20), contra Postgres real.
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero bajar en Excel las
 * ventas de mi sistema anterior, con todas sus columnas y con lo que pasó con
 * cada fila, para dárselas a mi contador.
 *
 * Pasos en pantalla: «Datos del sistema anterior» → «Ventas» → filtro por año →
 * «Descargar» → «Estamos armando el archivo» → abro el Excel.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */
type World = Awaited<ReturnType<typeof archiveQueryWorld>>;

const BASE = '/api/store/imports/archive';

async function within(fn: (w: World, h: TwoStoreHarness) => Promise<void>, sheet_rows?: number): Promise<void> {
  await withTwoStores(async (h) => {
    const w = await archiveQueryWorld(h, sheet_rows);
    try {
      await fn(w, h);
    } finally {
      await w.app.close();
    }
  });
}

const http = (w: World) => request(w.app.getHttpServer());
const ask = (w: World, set: number, filter: Record<string, unknown> = {}) => http(w).post(`${BASE}/${set}/export`).send(filter);
const file = (w: World, id: string) =>
  http(w).get(`${BASE}/exports/${id}/file`).buffer(true).parse((res, done) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  });
const jobOf = (w: World, id: string) => w.queue.jobs.get(`import-archive-export-${id}`);
const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith('vendix-archive-export-'));

async function sheetOf(body: Buffer) {
  const book = new Workbook();
  await book.xlsx.load(body as any);
  const [sheet, ...more] = book.worksheets;
  expect(more).toEqual([]);
  const rows: unknown[][] = [];
  sheet.eachRow({ includeEmpty: true }, (row) => rows.push(Array.from({ length: sheet.columnCount }, (_, i) => row.getCell(i + 1).value)));
  return { sheet, rows };
}

const sales = (n: number, year = 2025) =>
  Array.from({ length: n }, (_, i) => [`FV-${i + 1}`, `${year}-0${(i % 9) + 1}-10`, i % 2 ? '52123456' : '900123456', 'Cliente', String(1000 + i), 'Ana']);
const out = () => ({ outcome: 'out_of_scope', failure_code: 'historical_sales' });

describeTwoStores('Archivo histórico · Excel · Postgres (u6-04)', () => {
  jest.setTimeout(180_000);
  afterAll(() => closeTwoStoreHarness());

  it('pedir, armar y descargar: todas las filas y columnas como venían, su estado y su motivo; queda en la auditoría', async () => {
    await within(async (w, h) => {
      const { run, sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(1_200)], table: SALES_TABLE, result: out }]);
      const { data } = (await ask(w, sets[0]).expect(202)).body;
      expect(data).toMatchObject({ archive_id: sets[0], status: 'queued', rows: 1_200, expires_at: null });
      expect(data.file_name).toMatch(/^Ventas_históricas_.*_\d{4}-\d{2}-\d{2}\.xlsx$/);
      await http(w).get(`${BASE}/exports/${data.export_id}/file`).expect(409);

      await w.work(jobOf(w, data.export_id));
      const status = (await http(w).get(`${BASE}/exports/${data.export_id}`).expect(200)).body.data;
      expect(status).toMatchObject({ status: 'ready', rows_done: 1_200, expires_at: expect.any(String) });

      const res = await file(w, data.export_id).expect(200);
      expect(res.headers['content-disposition']).toContain('attachment;');
      expect(res.headers['cache-control']).toBe('no-store');
      const { rows } = await sheetOf(res.body);
      expect(rows[0]).toEqual(['Fila', 'Estado', 'Detalle', ...SALES]);
      expect(rows.slice(1)).toEqual(sales(1_200).map((cells, i) => [i + 2, 'Solo consulta', 'Ventas históricas: se guarda solo para consulta.', ...cells]));

      // Encrypted, under the prefix S3 empties in 4 days; nothing is left on the disk of the worker.
      const key = importArchiveExportKey(h.a, data.export_id);
      expect(w.bucket.versionsOf(key).at(-1)).toMatchObject({ sse: 'AES256' });
      expect(key.startsWith(`imports/${h.a.organization_id}/${h.a.store_id}/`)).toBe(true);
      expect(leftovers()).toEqual([]);

      for (const action of ['import.archive_export_requested', 'import.archive_export_downloaded']) {
        const [log, ...more] = await w.audits(action);
        expect(more).toEqual([]);
        expect(log).toMatchObject({
          user_id: h.a.user_id, store_id: h.a.store_id, resource: 'import_run', resource_id: run.id,
          metadata: { archive_id: sets[0], export_id: data.export_id, rows: 1_200, filters: [] },
        });
      }
    });
  });

  it('una celda y un nombre de columna que empiezan por = salen como texto; un número negativo y un cero a la izquierda, idénticos', async () => {
    await within(async (w, h) => {
      const lines = [
        ['=HYPERLINK("http://x")', '@SUM(A1)', 'Código', 'Saldo'],
        ['=1+1', '+1-1', '007', '-5'],
        ['@SUM(A1:A2)', '-2+3', '0,50', '+573001234567'],
      ];
      const { sets } = await w.keep(h.a, [{ lines, result: () => ({ outcome: 'error', failure_code: 'price_invalid' }) }]);
      const { data } = (await ask(w, sets[0]).expect(202)).body;
      await w.work(jobOf(w, data.export_id));
      const { sheet, rows } = await sheetOf((await file(w, data.export_id).expect(200)).body);
      expect(rows.map((r) => r.slice(3))).toEqual([
        [`'=HYPERLINK("http://x")`, `'@SUM(A1)`, 'Código', 'Saldo'],
        [`'=1+1`, `'+1-1`, '007', '-5'],
        [`'@SUM(A1:A2)`, `'-2+3`, '0,50', '+573001234567'],
      ]);
      sheet.eachRow((row) => row.eachCell((cell) => expect(cell.type).not.toBe(ValueType.Formula)));
    });
  });

  it('con los filtros de la búsqueda: solo esas filas, y el documento buscado no queda en la cola ni en la auditoría', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(1_100)], table: SALES_TABLE, result: out }]);
      const filter = { document: '52.123.456', date_from: '2025-02-01', date_to: '2025-02-28' };
      const { data } = (await ask(w, sets[0], filter).expect(202)).body;
      const wanted = sales(1_100).flatMap((cells, i) => (cells[2] === '52123456' && cells[1].startsWith('2025-02') ? [i + 2] : []));
      expect(data.rows).toBe(wanted.length);
      const job = jobOf(w, data.export_id);
      await w.work(job);
      const { rows } = await sheetOf((await file(w, data.export_id).expect(200)).body);
      expect(rows.slice(1).map((r) => r[0])).toEqual(wanted);
      expect(JSON.stringify([job.data, await w.audits('import.archive_export_requested')])).not.toMatch(/52\.?123\.?456/);
      await ask(w, sets[0], { document: '99999999' }).expect(409);
    });
  });

  it('filtrado por nombre: solo sus filas, y el nombre buscado no queda en la cola ni en la auditoría (u6-37)', async () => {
    await within(async (w, h) => {
      const row = (n: number, name: string) => [`FV-${n}`, '2025-01-01', '900123456', name, '100', 'Ana'];
      const lines = [SALES, row(1, 'Laura Gómez'), row(2, 'Laura Muñoz'), row(3, 'GÓMEZ LAURA'), row(4, 'Pedro Gómez')];
      const { sets } = await w.keep(h.a, [{ lines, table: SALES_TABLE, result: out }]);
      const { data } = (await ask(w, sets[0], { name: 'gomez laura' }).expect(202)).body;
      expect(data.rows).toBe(2);
      // The same words are the same download.
      expect((await ask(w, sets[0], { name: 'Laura GÓMEZ' }).expect(202)).body.data.export_id).toBe(data.export_id);
      const job = jobOf(w, data.export_id);
      await w.work(job);
      const { rows } = await sheetOf((await file(w, data.export_id).expect(200)).body);
      expect(rows.slice(1).map((r) => [r[0], r[6]])).toEqual([[2, 'Laura Gómez'], [4, 'GÓMEZ LAURA']]);
      expect(JSON.stringify([job.id, job.data, await w.audits('import.archive_export_requested'), await w.audits('import.archive_export_downloaded')])).not.toMatch(/laura|g[oó]mez/i);
      await ask(w, sets[0], { name: 'lau' }).expect(409);
    });
  });

  it('una tienda con tres descargas en curso recibe el aviso y nada queda en la cola; otra tienda sí pide la suya (u6-37)', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(8)], table: SALES_TABLE, result: out }]);
      const { sets: others } = await w.keep(h.b, [{ lines: [SALES, ...sales(8)], table: SALES_TABLE, result: out }]);
      const number = (n: number) => ({ number: `FV-${n}` });
      const ready = (await ask(w, sets[0], number(8)).expect(202)).body.data.export_id;
      await w.work(jobOf(w, ready));
      const asked: string[] = [];
      for (const n of [1, 2, 3]) asked.push((await ask(w, sets[0], number(n)).expect(202)).body.data.export_id);
      jobOf(w, asked[0]).state = 'active';
      jobOf(w, asked[1]).state = 'delayed';
      const queued = w.queue.jobs.size;
      for (const n of [4, 5, 8]) {
        const res = await ask(w, sets[0], number(n)).expect(409);
        expect(JSON.stringify(res.body)).toContain('Ya hay 3 descargas en curso en esta tienda');
      }
      expect(w.queue.jobs.size).toBe(queued);
      // The one that was already made is still there.
      await file(w, ready).expect(200);
      expect((await ask(w, sets[0], number(2)).expect(202)).body.data).toMatchObject({ export_id: asked[1], status: 'queued' });
      expect(await w.audits('import.archive_export_requested')).toHaveLength(4);

      w.as(h.b);
      await ask(w, others[0], number(1)).expect(202);
      w.as(h.a);
      await w.work(jobOf(w, asked[0]));
      await ask(w, sets[0], number(4)).expect(202);
      await ask(w, sets[0], number(5)).expect(409);
    });
  });

  it('cinco descargas pedidas a la vez no pasan del tope (u6-37)', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(8)], table: SALES_TABLE, result: out }]);
      // Nobody is in the queue when they all look.
      const add = w.queue.add.getMockImplementation()!;
      let waiting = 0;
      let open: () => void = () => undefined;
      const all = new Promise<void>((resolve) => (open = resolve));
      w.queue.add.mockImplementation(async (...args) => {
        if ((waiting += 1) === 5) open();
        await all;
        return add(...args);
      });
      const statuses = await Promise.all([1, 2, 3, 4, 5].map(async (n) => (await ask(w, sets[0], { number: `FV-${n}` })).status));
      expect(statuses.filter((s) => s === 202).length).toBeGreaterThan(0);
      expect(statuses.filter((s) => s === 202).length).toBe(w.queue.jobs.size);
      expect(w.queue.jobs.size).toBeLessThanOrEqual(3);
      expect(new Set(statuses)).toEqual(new Set([202, 409]));
    });
  });

  it('lo que no cabe en una hoja sigue en otra con sus encabezados, sin perder ni repetir filas (u6-37)', async () => {
    for (const [cap, sizes] of [[700, [700, 500]], [600, [600, 600]], [1_200, [1_200]]] as const) {
      await within(async (w, h) => {
        const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(1_200)], table: SALES_TABLE, result: out }]);
        const { data } = (await ask(w, sets[0]).expect(202)).body;
        await w.work(jobOf(w, data.export_id));
        const book = new Workbook();
        await book.xlsx.load((await file(w, data.export_id).expect(200)).body as any);
        const rows = book.worksheets.map((sheet) => {
          const values: unknown[][] = [];
          sheet.eachRow((row) => values.push(Array.from({ length: SALES.length + 3 }, (_, i) => row.getCell(i + 1).value)));
          return values;
        });
        expect(rows.map((r) => r.length - 1)).toEqual([...sizes]);
        for (const [headers] of rows) expect(headers).toEqual(['Fila', 'Estado', 'Detalle', ...SALES]);
        expect(new Set(book.worksheets.map((sheet) => sheet.name)).size).toBe(sizes.length);
        expect(rows.flatMap((r) => r.slice(1).map((cells) => [cells[0], ...cells.slice(3)]))).toEqual(sales(1_200).map((cells, i) => [i + 2, ...cells]));
      }, cap);
    }
  });

  it('a las 23 horas se descarga; a las 25 dice que venció aunque el trabajo siga en la cola, y pedirla otra vez la arma de nuevo (u6-37)', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(3)], table: SALES_TABLE, result: out }]);
      const { export_id } = (await ask(w, sets[0]).expect(202)).body.data;
      const job = jobOf(w, export_id);
      await w.work(job);
      const made = job.finishedOn;
      const HOUR = 3_600_000;
      const clock = jest.spyOn(Date, 'now');
      try {
        clock.mockReturnValue(made + 23 * HOUR);
        expect((await http(w).get(`${BASE}/exports/${export_id}`).expect(200)).body.data).toMatchObject({ status: 'ready', expires_at: new Date(made + 24 * HOUR).toISOString() });
        await file(w, export_id).expect(200);

        clock.mockReturnValue(made + 25 * HOUR);
        expect(jobOf(w, export_id)).toBe(job);
        for (const path of ['', '/file']) {
          const res = await http(w).get(`${BASE}/exports/${export_id}${path}`).expect(404);
          expect(JSON.stringify(res.body)).toContain('Esta descarga ya no está disponible. Pídela de nuevo.');
        }
        expect(await w.audits('import.archive_export_downloaded')).toHaveLength(1);

        expect((await ask(w, sets[0]).expect(202)).body.data).toMatchObject({ export_id, status: 'queued', expires_at: null });
        const again = jobOf(w, export_id);
        expect(again).not.toBe(job);
        await w.work(again);
        await file(w, export_id).expect(200);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it('un nombre de columna más largo que una celda de Excel se corta igual que ella, y el archivo abre (u6-37)', async () => {
    await within(async (w, h) => {
      const headers = ['x'.repeat(40_000), `=${'y'.repeat(32_766)}`, 'z'.repeat(32_767)];
      const { sets } = await w.keep(h.a, headers.map((header) => ({ lines: [['SKU', header], ['A', '1']], result: out })));
      const names: string[] = [];
      for (const set of sets) {
        const { data } = (await ask(w, set).expect(202)).body;
        await w.work(jobOf(w, data.export_id));
        const { rows } = await sheetOf((await file(w, data.export_id).expect(200)).body);
        expect(rows[1].slice(3)).toEqual(['A', '1']);
        names.push(rows[0][4] as string);
      }
      expect(names.map((name) => name.length)).toEqual([32_767, 32_767, 32_767]);
      for (const cut of names.slice(0, 2)) expect(cut).toMatch(/… \(sigue en el archivo original\)$/);
      expect(names[1].startsWith("'=y")).toBe(true);
      expect(names[2]).toBe(headers[2]);
    });
  });

  it('el trabajo corre con la tienda, la organización y la persona que lo pidió, y no toca el contexto de nadie más', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(3)], table: SALES_TABLE, result: out }]);
      const { data } = (await ask(w, sets[0]).expect(202)).body;
      const job = jobOf(w, data.export_id);
      const seen: unknown[] = [];
      const real = w.downloads.build.bind(w.downloads);
      jest.spyOn(w.downloads, 'build').mockImplementation(async (...args) => {
        const { store_id, organization_id, user_id } = RequestContextService.getContext()!;
        seen.push({ store_id, organization_id, user_id });
        return real(...args);
      });
      const other = { ...h.b, is_super_admin: false, is_owner: false, roles: [], permissions: [], request_id: 'otra' } as any;
      await RequestContextService.runIsolated(other, async () => {
        const working = w.work(job);
        expect(RequestContextService.getContext()?.store_id).toBe(h.b.store_id);
        await working;
        expect(RequestContextService.getContext()?.store_id).toBe(h.b.store_id);
      });
      expect(seen).toEqual([{ store_id: h.a.store_id, organization_id: h.a.organization_id, user_id: h.a.user_id }]);
      expect((RequestContextService as any).currentContext?.store_id).not.toBe(h.a.store_id);
    });
  });

  it('un trabajo de otra tienda no arma nada con estos datos, y nadie más descarga el archivo', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(3)], table: SALES_TABLE, result: out }]);
      const { data } = (await ask(w, sets[0]).expect(202)).body;
      const job = jobOf(w, data.export_id);
      for (const store of [h.b, h.c]) {
        const { store_id, organization_id, user_id } = store;
        await expect(w.processor.process({ ...job, data: { ...job.data, store_id, organization_id, user_id } })).rejects.toThrow('is not of store');
      }
      expect(w.bucket.liveKeys().filter((k) => k.startsWith('imports/'))).toEqual([]);
      await w.work(job);

      const colleague = (await h.insert('users', { organization_id: h.a.organization_id, username: 'otra', email: 'otra@harness.test', first_name: 'Otra', last_name: 'P', password: 'x' })) as number;
      for (const enter of [() => w.as(h.b), () => w.as(h.c), () => w.as(h.a, OWNER, colleague)]) {
        enter();
        await http(w).get(`${BASE}/exports/${data.export_id}`).expect(404);
        await file(w, data.export_id).expect(404);
      }
      w.as(h.b);
      await ask(w, sets[0]).expect(404);
    });
  });

  it('pide los dos permisos, y el de Nómina cuando toca: también al descargar lo que ya estaba armado', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [
        { lines: [SALES, ...sales(3)], table: SALES_TABLE, result: out },
        { lines: [['Nombre', 'Salario'], ['Ana', '2000000']], table: { unsupported_kind: SETTLED_PAYROLL.kind }, result: () => ({ outcome: 'out_of_scope' }) },
      ]);
      for (const permissions of [['store:imports:read', READ], ['store:imports:read', EXPORT], ['store:pos:access']]) {
        w.as(h.a, permissions);
        await ask(w, sets[0]).expect(403);
      }
      expect(w.queue.add).not.toHaveBeenCalled();
      w.as(h.a, [READ, EXPORT]);
      await ask(w, sets[0]).expect(202);
      await ask(w, sets[1]).expect(403);

      w.as(h.a);
      const { data } = (await ask(w, sets[1]).expect(202)).body;
      await w.work(jobOf(w, data.export_id));
      w.as(h.a, OWNER.filter((p) => !PAYROLL.includes(p)));
      await file(w, data.export_id).expect(403);
      w.as(h.a, OWNER.filter((p) => p !== READ));
      await file(w, data.export_id).expect(403);
      expect(await w.audits('import.archive_export_downloaded')).toEqual([]);
    });
  });

  it('pedir dos veces lo mismo es una sola descarga mientras se arma; ya lista, se arma otra vez con el estado de hoy', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [['SKU'], ['A'], ['B']], result: (n) => ({ outcome: 'created', entity: 'products', entity_id: n }) }]);
      const first = (await ask(w, sets[0]).expect(202)).body.data;
      expect((await ask(w, sets[0]).expect(202)).body.data.export_id).toBe(first.export_id);
      expect(w.queue.add).toHaveBeenCalledTimes(1);
      await w.work(jobOf(w, first.export_id));

      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id }, data: { state: 'reverted' } });
      expect((await ask(w, sets[0]).expect(202)).body.data).toMatchObject({ export_id: first.export_id, status: 'queued' });
      await w.work(jobOf(w, first.export_id));
      const { rows } = await sheetOf((await file(w, first.export_id).expect(200)).body);
      expect(rows.slice(1).map((r) => r[1])).toEqual(['Carga deshecha', 'Carga deshecha']);
    });
  });

  it('una fila suprimida sale vacía y una celda más larga que las de Excel se corta y lo dice', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [['SKU', 'Nota'], ['A', 'x'.repeat(40_000)], ['B', 'Laura 52123456']], result: out }]);
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 3 }, data: { state: 'erased' } });
      const { data } = (await ask(w, sets[0]).expect(202)).body;
      await w.work(jobOf(w, data.export_id));
      const { rows } = await sheetOf((await file(w, data.export_id).expect(200)).body);
      expect((rows[1][4] as string).length).toBe(32_767);
      expect(rows[1][4]).toMatch(/x… \(sigue en el archivo original\)$/);
      expect(rows[2]).toEqual([3, 'Dato eliminado a solicitud', 'Dato eliminado a solicitud', null, null]);
    });
  });

  it('no se arma un Excel con estados que no son los últimos: ni al pedirlo, ni si un deshacer llega antes o durante el trabajo', async () => {
    await within(async (w, h) => {
      const { run, sets } = await w.keep(h.a, [{ lines: [['SKU'], ['A'], ['B']], result: (n) => ({ outcome: 'created', entity: 'products', entity_id: n }) }]);
      const move = (archive_status: string) => h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { archive_status } });
      for (const [status, text] of [['pending', 'Todavía estamos guardando'], ['writing', 'Todavía estamos guardando'], ['failed', 'aún no están listos']]) {
        await move(status);
        expect(JSON.stringify((await ask(w, sets[0]).expect(409)).body)).toContain(text);
      }
      expect(w.queue.add).not.toHaveBeenCalled();

      const unmade = async (id: string) => {
        expect((await http(w).get(`${BASE}/exports/${id}`).expect(200)).body.data).toMatchObject({ status: 'failed', expires_at: null, message: expect.stringContaining('cambió mientras') });
        await file(w, id).expect(409);
        expect(w.bucket.liveKeys().filter((k) => k.startsWith('imports/'))).toEqual([]);
        expect(leftovers()).toEqual([]);
      };
      await move('complete');
      const { export_id } = (await ask(w, sets[0]).expect(202)).body.data;
      await move('pending');
      await w.work(jobOf(w, export_id));
      await unmade(export_id);

      await move('complete');
      await ask(w, sets[0]).expect(202);
      const page = w.query.page.bind(w.query);
      const during = jest.spyOn(w.query, 'page').mockImplementation(async (...args) => {
        await move('pending');
        return page(...args);
      });
      await w.work(jobOf(w, export_id));
      during.mockRestore();
      await unmade(export_id);

      await move('complete');
      await ask(w, sets[0]).expect(202);
      await w.work(jobOf(w, export_id));
      const { rows } = await sheetOf((await file(w, export_id).expect(200)).body);
      expect(rows.slice(1).map((r) => r[1])).toEqual(['Cargada', 'Cargada']);
    });
  });

  it('un Excel ya listo no se entrega si después se deshizo la importación: dice por qué, y pedirlo otra vez arma uno con los estados de hoy; sin cambios se descarga (u6-05)', async () => {
    await within(async (w, h) => {
      const sheet = { lines: [['SKU'], ['A'], ['B']], result: (n: number) => ({ outcome: 'created', entity: 'products', entity_id: n }) };
      const { run, sources, sets } = await w.keep(h.a, [sheet]);
      const { sets: others } = await w.keep(h.a, [sheet]);
      const made = async (set: number) => {
        const { export_id } = (await ask(w, set).expect(202)).body.data;
        await w.work(jobOf(w, export_id));
        return export_id as string;
      };
      const mine = await made(sets[0]);
      const other = await made(others[0]);
      const ready = (await http(w).get(`${BASE}/exports/${mine}`).expect(200)).body.data;
      expect(ready).toMatchObject({ status: 'ready', made_at: new Date(jobOf(w, mine).finishedOn).toISOString() });
      const before = await sheetOf((await file(w, mine).expect(200)).body);
      expect(before.rows.slice(1).map((r) => r[1])).toEqual(['Cargada', 'Cargada']);

      const refused = async () => {
        const status = (await http(w).get(`${BASE}/exports/${mine}`).expect(200)).body.data;
        expect(status).toMatchObject({ status: 'failed', expires_at: null, made_at: null, message: expect.stringContaining('El estado de estas filas cambió') });
        const res = await http(w).get(`${BASE}/exports/${mine}/file`).expect(409);
        expect(JSON.stringify(res.body)).toContain(status.message);
      };
      // The end of an undo: its records, and the archive to be brought up to date behind.
      const { id: table_id } = await h.tx.import_tables.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id, source_id: sources[0] } });
      await h.tx.import_run_items.createMany({
        data: [2, 3].map((entity_id) => ({
          run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, table_id, entity: 'products', entity_id, action: 'created', revert_status: 'reverted',
        })),
      });
      await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { status: 'reverted', archive_status: 'pending' } });
      await refused();
      expect(await w.writer.execute({ id: run.id, store_id: run.store_id })).toBe('complete');
      await refused();
      expect(await w.audits('import.archive_export_downloaded')).toHaveLength(1);
      // Nothing changed in the other set.
      expect((await http(w).get(`${BASE}/exports/${other}`).expect(200)).body.data.status).toBe('ready');
      await file(w, other).expect(200);

      expect((await ask(w, sets[0]).expect(202)).body.data).toMatchObject({ export_id: mine, status: 'queued', made_at: null });
      await w.work(jobOf(w, mine));
      const { rows } = await sheetOf((await file(w, mine).expect(200)).body);
      expect(rows.slice(1).map((r) => r[1])).toEqual(['Carga deshecha', 'Carga deshecha']);
    });
  });

  it('una sola fila que cambia, aunque no esté en lo filtrado, o un archivo armado sin saber con qué estados: no se entrega (u6-05)', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(3)], table: SALES_TABLE, result: out }]);
      const made = async () => {
        const { export_id } = (await ask(w, sets[0], { number: 'FV-1' }).expect(202)).body.data;
        await w.work(jobOf(w, export_id));
        await file(w, export_id).expect(200);
        return export_id as string;
      };
      const id = await made();
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 4 }, data: { state: 'erased' } });
      await file(w, id).expect(409);

      await made();
      // Made before the states were noted down.
      delete jobOf(w, id).returnvalue.states;
      await file(w, id).expect(409);
      await made();
    });
  });

  it('si los estados cambian y vuelven a quedar al día mientras se arma, ese archivo no queda (u6-05)', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(3)], table: SALES_TABLE, result: out }]);
      const { export_id } = (await ask(w, sets[0]).expect(202)).body.data;
      const page = w.query.page.bind(w.query);
      const during = jest.spyOn(w.query, 'page').mockImplementation(async (...args) => {
        const rows = await page(...args);
        await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id }, data: { state: 'erased' } });
        return rows;
      });
      await w.work(jobOf(w, export_id));
      during.mockRestore();
      expect(w.bucket.liveKeys().filter((k) => k.startsWith('imports/'))).toEqual([]);
      await file(w, export_id).expect(409);
    });
  });

  it('la misma descarga pedida a la vez desde dos pestañas cuando ya estaba lista: la segunda mira el que se está armando', async () => {
    await within(async (w, h) => {
      const { sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(3)], table: SALES_TABLE, result: out }]);
      const { export_id } = (await ask(w, sets[0]).expect(202)).body.data;
      const job = jobOf(w, export_id);
      await w.work(job);
      // It looked finished, and when it is going to be removed the other request already started it again.
      const remove = job.remove;
      job.remove = async () => {
        job.state = 'active';
        return remove();
      };
      expect((await ask(w, sets[0]).expect(202)).body.data).toMatchObject({ export_id, status: 'running' });
      expect(w.queue.add).toHaveBeenCalledTimes(1);
    });
  });

  it('lo que todavía se está guardando no se descarga a medias, y si S3 falla el trabajo falla sin dejar nada', async () => {
    await within(async (w, h) => {
      const { run, sources, sets } = await w.keep(h.a, [{ lines: [SALES, ...sales(700)], table: SALES_TABLE, result: out }]);
      await h.tx.import_archives.updateMany({ where: { id: sets[0], store_id: h.a.store_id }, data: { status: 'writing' } });
      await ask(w, sets[0]).expect(409);
      await h.tx.import_archives.updateMany({ where: { id: sets[0], store_id: h.a.store_id }, data: { status: 'complete' } });

      const { data } = (await ask(w, sets[0]).expect(202)).body;
      const second = importArchiveChunkKey(run, sources[0], 's1', 1);
      let reads = 0;
      w.hooks.before = (name, input) => {
        // The first look is only for the names of its columns.
        if (name === 'GetObjectCommand' && input.Key === second && ++reads === 2) throw new Error('S3 down');
      };
      await expect(w.work(jobOf(w, data.export_id))).rejects.toThrow();
      expect(w.bucket.liveKeys().filter((k) => k.startsWith('imports/'))).toEqual([]);
      expect(leftovers()).toEqual([]);
      expect((await http(w).get(`${BASE}/exports/${data.export_id}`).expect(200)).body.data.status).toBe('failed');
      await file(w, data.export_id).expect(409);
      // Asked for again, it is made.
      w.hooks.before = undefined;
      await ask(w, sets[0]).expect(202);
      await w.work(jobOf(w, data.export_id));
      await file(w, data.export_id).expect(200);
    });
  });
});
