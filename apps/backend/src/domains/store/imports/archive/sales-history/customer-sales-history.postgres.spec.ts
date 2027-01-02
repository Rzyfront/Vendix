/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the service only needs `capture`.
jest.mock('../../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import * as XLSX from 'xlsx';
import * as request from 'supertest';
import { closeTwoStoreHarness, describeTwoStores, withTwoStores, type HarnessStore, type TwoStoreHarness } from '../../../../../../test/imports/two-store.harness';
import { ImportCascadeService } from '../../classify/cascade/import-cascade.service';
import { RegistryCascadeTargetCatalog } from '../../classify/cascade/target-catalog';
import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { importSourceArchiveKey } from '../../cleanup/import-archive-key';
import { OWNER, READ, SALES, SALES_TABLE, archiveQueryWorld, type KeptSheet } from '../import-archive-query.world-spec';
import { sha } from '../import-archive.world-spec';

/**
 * u6-06 · «Compras anteriores» en el perfil del cliente (odd/tasks/
 * importador-universal.md §18.3, §18.5; D21, S25), contra Postgres real.
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero abrir el perfil de
 * un cliente y ver lo que me compró en el sistema anterior, con sus productos,
 * para responderle por una factura vieja; sin que esas ventas entren a mis
 * reportes, a la caja, al inventario ni a la numeración de la DIAN.
 *
 * Pasos en pantalla: Clientes → Laura Gómez → «Compras anteriores» → FV-1032 →
 * veo sus productos. El cajero, que solo ve clientes, no tiene el bloque.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */
type World = Awaited<ReturnType<typeof archiveQueryWorld>>;

const CUSTOMERS = 'store:customers:read';
const BOTH = [...OWNER, CUSTOMERS];
const LINES = ['Factura', 'SKU', 'Producto', 'Cantidad', 'Precio unitario', 'Total'];
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const out = () => ({ outcome: 'out_of_scope', failure_code: 'historical_sales' });
const heads = (lines: string[][]): KeptSheet => ({ table: SALES_TABLE, result: out, lines: [SALES, ...lines] });
const products = (lines: string[][], kind = 'historical_sales', columns = LINES): KeptSheet => ({ table: { unsupported_kind: kind }, result: out, lines: [columns, ...lines] });

/** Everything the store counts: rows and what they say. */
const BOOKS = [
  ...['orders', 'order_items', 'invoices', 'invoice_items', 'payments', 'inventory_movements', 'stock_levels', 'accounting_entries', 'accounting_entry_lines'],
  ...['invoice_number_reservations', 'invoice_resolutions', 'commission_calculations', 'cash_register_movements', 'users', 'products'],
];
async function photo(h: TwoStoreHarness): Promise<Record<string, unknown>> {
  const found: Record<string, unknown> = {};
  for (const table of BOOKS) {
    [found[table]] = await h.tx.$queryRawUnsafe<unknown[]>(`SELECT COUNT(*)::int AS rows, md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS content FROM "${table}" t`);
  }
  return found;
}

async function within(fn: (w: World, h: TwoStoreHarness) => Promise<void>): Promise<void> {
  await withTwoStores(async (h) => {
    const w = await archiveQueryWorld(h);
    w.as(h.a, BOTH);
    try {
      await fn(w, h);
    } finally {
      await w.app.close();
    }
  });
}

let roleId: number | null = null;
async function customer(h: TwoStoreHarness, store: HarnessStore, document_number: string | null, extra: Record<string, any> = {}): Promise<number> {
  const found = await h.tx.roles.findFirst({ where: { name: 'customer' }, select: { id: true } });
  roleId = found?.id ?? (await h.insert('roles', { name: 'customer' }));
  const id = (await h.insert('users', { organization_id: store.organization_id, first_name: 'Laura', last_name: 'Gómez', document_number, ...extra }))!;
  await h.insert('store_users', { store_id: store.store_id, user_id: id });
  await h.insert('user_roles', { user_id: id, role_id: roleId });
  return id;
}

const url = (id: number | string, rest = '') => `/api/store/imports/archive/customers/${id}/purchases${rest}`;
const get = (w: World, path: string, query: Record<string, unknown> = {}) => request(w.app.getHttpServer()).get(path).query(query);
const list = async (w: World, id: number, query: Record<string, unknown> = {}) => (await get(w, url(id), query).expect(200)).body;
const detail = async (w: World, id: number, view: { archive_id: number; row_number: number }) =>
  (await get(w, url(id, `/${view.archive_id}/${view.row_number}`)).expect(200)).body.data;
const brief = (body: any) => body.data.map((p: any) => [p.number, p.date, p.total]);
const linesOf = (view: any) => view.lines.map((l: any) => [l.sku, l.quantity, l.total]);

/** What the real cascade, without AI, says each sheet is; `answers`, what the person says of the ones it asks about. */
async function kindsOf(sheets: [string, unknown[][]][], answers: Record<string, string>): Promise<string[]> {
  const normalizer = new TableNormalizer({ today: '2026-12-29' });
  const tables = sheets.map(([name, rows], i) => {
    const table_key = `s${i + 1}`;
    const [table] = normalizer.normalize({ table_key, locator: name, rows: rows.map((row) => row.map(String)) });
    return { table_id: table_key, source_id: 1, table_key, locator: name, format: 'sheet' as const, table, sheet_name: name };
  });
  const cascade = new ImportCascadeService(new RegistryCascadeTargetCatalog(), {} as never, {} as never, undefined, undefined, IMPORT_DEFERRED_KINDS);
  const run = { run_id: 1, run_public_id: 'p', revision: 0, attempt: 1, store_id: 1, organization_id: 1, ai_disabled: true, tables };
  const open = (all: Awaited<ReturnType<typeof cascade.classify>>['tables']) => all.filter((table) => table.decisions.some((d) => d.status === 'open')).map((table) => sheets[tables.findIndex((t) => t.table_id === table.table_id)][0]);
  expect(open((await cascade.classify(run)).tables)).toEqual(Object.keys(answers));
  const found = await cascade.classify({ ...run, person_targets: Object.fromEntries(Object.entries(answers).map(([name, answer]) => [`1|s${sheets.findIndex(([sheet]) => sheet === name) + 1}`, answer])) });
  expect(open(found.tables)).toEqual([]);
  return found.tables.map((table) => table.unsupported_kind ?? '');
}

/** A workbook of an import, recognised by the real cascade and archived by the real writer. */
async function keepWorkbook(w: World, h: TwoStoreHarness, sheets: [string, unknown[][]][], answers: Record<string, string> = {}) {
  const kinds = await kindsOf(sheets, answers);
  const book = XLSX.utils.book_new();
  for (const [name, rows] of sheets) XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
  const body: Buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
  const run = await h.createRun(h.a, { archive_status: 'pending' });
  const own = { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id };
  await h.tx.import_tables.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
  const source = await h.tx.import_sources.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
  const archive_key = importSourceArchiveKey(run, source.id);
  w.bucket.seed(archive_key, body, XLSX_MIME);
  await h.tx.import_sources.updateMany({
    where: { id: source.id, store_id: run.store_id },
    data: { file_name: 'ventas.xlsx', mime: XLSX_MIME, sha256: sha(body), size_bytes: BigInt(body.length), storage_status: 'deleted', archived_at: new Date(), archive_key },
  });
  for (const [i, [name, rows]] of sheets.entries()) {
    const received = rows.length - 1;
    await h.tx.import_tables.create({
      data: {
        ...own, source_id: source.id, table_key: `s${i + 1}`, locator: name, status: 'ready', unsupported_kind: kinds[i],
        column_map: rows[0].map((header, column_index) => ({ column_index, header })),
        row_ledger: { received, first_row: 2, last_row: received + 1, discarded: [] },
      } as any,
    });
  }
  expect(await w.writer.execute({ id: run.id, store_id: run.store_id })).toBe('complete');
  return { run, kinds };
}

describeTwoStores('Compras anteriores del cliente · Postgres (u6-06)', () => {
  jest.setTimeout(300_000);
  afterAll(() => closeTwoStoreHarness());

  it('un Excel de 8.000 facturas con 21.000 líneas se consulta por cliente, y ventas, caja, inventario, contabilidad y numeración quedan iguales', async () => {
    await within(async (w, h) => {
      const INVOICES = 8_000;
      const LINE_COUNT = 21_000;
      const laura = await customer(h, h.a, '52123456');
      const product = (await h.insert('products', { store_id: h.a.store_id, name: 'Café de origen', slug: 'cafe-origen', sku: 'SKU-7' }))!;
      // Something of each book, so that «the same» is not «nothing».
      const order = (await h.insert('orders', { store_id: h.a.store_id, customer_id: laura, order_number: 'P-1', grand_total: 5000 }))!;
      await h.insert('payments', { order_id: order, amount: 5000 });
      const tenant = { organization_id: h.a.organization_id, store_id: h.a.store_id };
      const accounting_entity_id = (await h.insert('accounting_entities', { ...tenant, name: 'Tienda' }))!;
      const resolution_id = (await h.insert('invoice_resolutions', { ...tenant, accounting_entity_id, prefix: 'SETP' }))!;
      const fiscal_period_id = (await h.insert('fiscal_periods', { organization_id: h.a.organization_id, accounting_entity_id, name: '2026' }))!;
      await h.insert('invoices', { ...tenant, accounting_entity_id, invoice_number: 'SETP-1' });
      await h.insert('invoice_number_reservations', { ...tenant, accounting_entity_id, resolution_id, prefix: 'SETP', number: 1 });
      await h.insert('accounting_entries', { ...tenant, accounting_entity_id, fiscal_period_id, entry_number: 'A-1' });
      await h.insert('inventory_movements', { organization_id: h.a.organization_id, product_id: product, quantity: 1 });
      const before = await photo(h);
      for (const table of ['orders', 'invoices', 'payments', 'inventory_movements', 'accounting_entries', 'invoice_number_reservations']) {
        expect((before[table] as { rows: number }).rows).toBeGreaterThan(0);
      }

      const head: unknown[][] = [SALES];
      const sold: unknown[][] = [LINES];
      for (let n = 1; n <= INVOICES; n += 1) {
        const count = n <= LINE_COUNT - INVOICES * 2 ? 3 : 2;
        // Laura has 20 of them.
        head.push([`FV-${n}`, `2025-${String((n % 12) + 1).padStart(2, '0')}-${String((n % 28) + 1).padStart(2, '0')}`, n % 400 === 0 ? 52123456 : 10_000_000 + n, `Cliente ${n}`, count * 1500, 'Ana']);
        for (let l = 0; l < count; l += 1) sold.push([`FV-${n}`, `SKU-${l + 7}`, `Producto ${l + 7}`, 1, 1500, 1500]);
      }
      expect([head.length - 1, sold.length - 1]).toEqual([INVOICES, LINE_COUNT]);
      await keepWorkbook(w, h, [['Facturas', head], ['Detalle', sold]]);
      expect(await h.tx.import_archives.findMany({ where: { store_id: h.a.store_id }, select: { kind: true, row_count: true }, orderBy: { id: 'asc' } })).toEqual([
        { kind: 'historical_sales', row_count: INVOICES },
        { kind: 'historical_sales', row_count: LINE_COUNT },
      ]);

      const seen: any[] = [];
      let cursor: string | undefined;
      const start = performance.now();
      do {
        const body = await list(w, laura, cursor ? { cursor } : {});
        expect(body.data.length).toBeLessThanOrEqual(10);
        seen.push(...body.data);
        cursor = body.meta.next_cursor ?? undefined;
      } while (cursor);
      expect(seen.map((p) => Number(p.number.slice(3))).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => (i + 1) * 400));
      expect(seen.map((p) => p.date)).toEqual(seen.map((p) => p.date).sort().reverse());
      const one = seen.find((p) => p.number === 'FV-4800');
      const view = await detail(w, laura, one);
      expect(view).toMatchObject({ number: 'FV-4800', date: '2025-01-13', total: '4500.0000', lines_note: null });
      expect(linesOf(view)).toEqual([['SKU-7', 1, 1500], ['SKU-8', 1, 1500], ['SKU-9', 1, 1500]]);
      expect(view.lines.map((l: any) => l.product)).toEqual([{ id: product, name: 'Café de origen' }, null, null]);
      expect(performance.now() - start).toBeLessThan(20_000);

      expect(await photo(h)).toEqual(before);
    });
  });

  it('en una sola hoja: agrupa las líneas de cada factura, también si solo la primera trae el número, y no suma el total repetido', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const one = ['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'SKU', 'Producto', 'Cantidad', 'Precio unitario', 'Total', 'Estado'];
      await w.keep(h.a, [
        products([
          ['FV-1', '2025-03-01', '52123456', 'Laura Gómez', 'A', 'Café', '2', '1000', '2000', 'Pagada'],
          ['FV-1', '2025-03-01', '52123456', 'Laura Gómez', 'B', 'Té', '1', '500', '500', 'Pagada'],
          ['FV-2', '2025-04-01', '52123456', 'Laura Gómez', 'A', 'Café', '1', '1000', '1500', 'Anulada'],
          ['', '', '', '', 'B', 'Té', '1', '500', '', ''],
          ['FV-3', '2025-04-01', '10203040', 'Otra persona', 'A', 'Café', '1', '1000', '1000', ''],
        ], 'historical_sales', one),
      ]);
      const body = await list(w, laura);
      expect(brief(body)).toEqual([['FV-2', '2025-04-01', '1500'], ['FV-1', '2025-03-01', '2500']]);
      expect(body.data.map((p: any) => p.source_state)).toEqual(['Anulada', 'Pagada']);
      expect(linesOf(await detail(w, laura, body.data[0]))).toEqual([['A', 1, null], ['B', 1, null]]);
      expect(linesOf(await detail(w, laura, body.data[1]))).toEqual([['A', 2, 2000], ['B', 1, 500]]);
    });
  });

  it('en una hoja cuyo número dice solo «Número», cada factura del mismo día sale aparte', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      await w.keep(h.a, [
        products([
          ['101', '2025-03-01', '52123456', 'A', 'Café', '1', '1000'],
          ['101', '2025-03-01', '52123456', 'B', 'Té', '1', '500'],
          ['102', '2025-03-01', '52123456', 'C', 'Pan', '3', '300'],
        ], 'historical_sales', ['Número', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total']),
      ]);
      const body = await list(w, laura);
      expect(brief(body).sort()).toEqual([['101', '2025-03-01', '1500'], ['102', '2025-03-01', '300']]);
      for (const purchase of body.data) expect((await detail(w, laura, purchase)).lines).toHaveLength(purchase.number === '101' ? 2 : 1);
    });
  });

  it('dos hojas: encuentra las líneas aunque estén en una hoja sin identificar, con «Número» o con el prefijo aparte, y no confunde dos prefijos', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      await w.keep(h.a, [
        heads([['FV-120', '2025-03-01', '52123456', 'Laura Gómez', '2500', 'Ana']]),
        products([['FV 0120', 'A', 'Café', '2'], ['FV 121', 'Z', 'Otro', '1'], ['FV 0120', 'B', 'Té', '1']], 'unknown', ['Número', 'SKU', 'Producto', 'Cantidad']),
      ]);
      await w.keep(h.a, [
        { ...heads([]), lines: [['Prefijo', 'Factura', 'Fecha', 'NIT cliente', 'Total'], ['FE', '9', '2025-02-01', '52123456', '100'], ['POS', '9', '2025-02-01', '10203040', '700'], ['FE', '10', '2025-01-01', '52123456', '800']] },
        products([['FE', '9', 'C', 'Pan', '1'], ['POS', '9', 'D', 'Queso', '7'], ['FE', '10', 'E', 'Miel', '8']], 'inventory_movements', ['Prefijo', 'Factura', 'SKU', 'Producto', 'Cantidad']),
      ]);
      await w.keep(h.a, [
        { ...heads([]), lines: [['Prefijo', 'Factura', 'Fecha', 'NIT cliente', 'Total'], ['X', '5', '2024-02-01', '52123456', '100'], ['Y', '5', '2024-02-01', '10203040', '700'], ['X', '6', '2024-01-01', '52123456', '800']] },
        products([['5', 'F', 'Pan', '1'], ['6', 'G', 'Queso', '7']], 'historical_sales', ['Factura', 'SKU', 'Producto', 'Cantidad']),
      ]);
      const { data } = await list(w, laura);
      expect(data.map((p: any) => p.number)).toEqual(['FV-120', 'FE-9', 'FE-10', 'X-5', 'X-6']);
      const skus = await Promise.all(data.map(async (p: any) => (await detail(w, laura, p)).lines.map((l: any) => l.sku)));
      // «5» may be X-5 or Y-5: nobody says which.
      expect(skus).toEqual([['A', 'B'], ['C'], ['E'], [], ['G']]);
    });
  });

  it('una factura sin líneas lo dice, y la que está en las dos hojas con su cliente sale una sola vez', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const { run } = await w.keep(h.a, [heads([['FV-1', '2025-03-01', '52123456', 'Laura Gómez', '-59900', 'Ana']])]);
      const alone = await list(w, laura);
      expect(brief(alone)).toEqual([['FV-1', '2025-03-01', '-59900.0000']]);
      expect(await detail(w, laura, alone.data[0])).toMatchObject({ total: '-59900.0000', lines: [], lines_note: 'El archivo no trae los productos de esta compra.' });
      await w.keep(h.a, [
        heads([['FV-7', '2025-05-01', '52123456', 'Laura Gómez', '300', 'Ana'], ['FV-8', '2025-05-02', '52123456', 'Laura Gómez', '400', 'Ana']]),
        products([['FV-7', '2025-05-01', '52123456', 'A', 'Café', '1', '300']], 'historical_sales', ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total']),
      ]);
      const both = await list(w, laura);
      expect(both.data.map((p: any) => p.number)).toEqual(['FV-8', 'FV-7', 'FV-1']);
      expect((await detail(w, laura, both.data[0])).lines_note).toBe('No encontramos los productos de esta compra en el archivo.');
      expect(linesOf(await detail(w, laura, both.data[1]))).toEqual([['A', 1, 300]]);
      expect(run.id).toBeGreaterThan(0);
    });
  });

  it('el mismo archivo importado dos veces no repite sus compras', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const sheets = [heads([['FV-1', '2025-03-01', '52123456', 'Laura Gómez', '300', 'Ana']]), products([['FV-1', 'A', 'Café', '1', '300', '300']])];
      await w.keep(h.a, sheets);
      const again = await w.keep(h.a, sheets);
      const { data } = await list(w, laura);
      expect(data).toHaveLength(1);
      expect(data[0].archive_id).toBe(again.sets[0]);
      expect(linesOf(await detail(w, laura, data[0]))).toEqual([['A', 1, 300]]);
    });
  });

  it('un cliente creado después ve sus compras sin que el archivo cambie, con el NIT escrito de cualquier forma', async () => {
    await within(async (w, h) => {
      await w.keep(h.a, [heads([
        ['FV-1', '2025-03-01', '900.123.456-7', 'Ferretería Sol', '100', 'Ana'],
        ['FV-2', '2025-03-02', '9001234567', 'Ferretería Sol', '200', 'Ana'],
        ['FV-3', '2025-03-03', 'NIT 900123456', 'Ferretería Sol', '300', 'Ana'],
      ])]);
      const kept = () => h.tx.$queryRawUnsafe(`SELECT md5(string_agg(e::text, '|' ORDER BY e.id)) AS content FROM import_archive_entries e`);
      const before = await kept();
      const objects = w.bucket.liveKeys().sort();
      for (const document of ['900123456', '900123456-7', '9001234567']) {
        const id = await customer(h, h.a, document);
        expect(brief(await list(w, id)).map(([n]: string[]) => n)).toEqual(['FV-3', 'FV-2', 'FV-1']);
      }
      expect(await kept()).toEqual(before);
      expect(w.bucket.liveKeys().sort()).toEqual(objects);
      // Nobody to look for: without a document, or with a placeholder.
      for (const document of [null, '0', '123']) expect((await list(w, await customer(h, h.a, document))).data).toEqual([]);
    });
  });

  it('el cajero con permiso de clientes recibe 403, y quien solo ve el archivo también; el dueño de otra tienda no ve nada', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const { sets } = await w.keep(h.a, [heads([['FV-1', '2025-03-01', '52123456', 'Laura Gómez', '300', 'Ana']])]);
      const paths = [url(laura), url(laura, `/${sets[0]}/2`)];
      for (const permissions of [[CUSTOMERS], [CUSTOMERS, 'store:imports:read', 'store:imports:use'], [READ], []]) {
        w.as(h.a, permissions);
        for (const path of paths) await get(w, path).expect(403);
      }
      // Without `store:imports:read`, only what they imported.
      w.as(h.a, [READ, CUSTOMERS], h.b.user_id);
      expect((await list(w, laura)).data).toEqual([]);
      await get(w, paths[1]).expect(404);
      w.as(h.a, [READ, CUSTOMERS]);
      expect((await list(w, laura)).data).toHaveLength(1);

      for (const other of [h.b, h.c]) {
        w.as(other, BOTH);
        for (const path of paths) await get(w, path).expect(404);
        const same = await customer(h, other, '52123456');
        expect((await list(w, same)).data).toEqual([]);
        await get(w, url(same, `/${sets[0]}/2`)).expect(404);
      }
    });
  });

  it('un cliente que no existe es 404, y la compra de otro cliente no se abre desde el suyo', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const other = await customer(h, h.a, '10203040');
      const { sets } = await w.keep(h.a, [heads([['FV-1', '2025-03-01', '52123456', 'Laura Gómez', '300', 'Ana'], ['FV-2', '2025-03-01', '99999999', 'Nadie', '300', 'Ana']])]);
      await get(w, url(2_000_000_000)).expect(404);
      await get(w, url(2_000_000_000, `/${sets[0]}/2`)).expect(404);
      await get(w, url('laura')).expect(400);
      // A user of the store who is not a customer.
      await get(w, url(h.a.user_id)).expect(404);
      await get(w, url(other, `/${sets[0]}/2`)).expect(404);
      await get(w, url(laura, `/${sets[0]}/3`)).expect(404);
      await get(w, url(laura), { cursor: 'nada' }).expect(422);
      // Erased at their request.
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 2 }, data: { state: 'erased' } });
      expect((await list(w, laura)).data).toEqual([]);
      await get(w, url(laura, `/${sets[0]}/2`)).expect(404);
    });
  });

  it('con S3 caído la lista dice qué falta y el detalle pide intentar de nuevo; cada mirada queda en auditoría sin documento ni nombre', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      await w.keep(h.a, [heads([['FV-1', '2025-03-01', '52123456', 'Laura Gómez', '300', 'Ana']])]);
      const { data } = await list(w, laura);
      await detail(w, laura, data[0]);
      const seen = [...(await w.audits('import.archive_searched')), ...(await w.audits('import.archive_row_viewed'))];
      expect(seen.map((a: any) => a.metadata.customer_id)).toEqual([laura, laura]);
      expect(JSON.stringify(seen, (_, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/52123456|Laura|FV-1/);
      w.hooks.before = (name) => {
        if (name === 'GetObjectCommand') throw new Error('S3 down');
      };
      const down = await list(w, laura);
      expect(down.data).toEqual([expect.objectContaining({ number: 'FV-1', total: '300.0000', note: expect.stringContaining('No pudimos leer') })]);
      await get(w, url(laura, `/${data[0].archive_id}/${data[0].row_number}`)).expect(503);
    });
  });

  it('lo que Laura vendió no sale como comprado por ella, aunque llene páginas; lo que compró sí', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const columns = ['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total', 'Cédula vendedor', 'Vendedor'];
      const sold = Array.from({ length: 30 }, (_, i) => [`FV-${i + 10}`, '2025-03-02', '', 'Consumidor final', '300', '52123456', 'Laura Gómez']);
      const { sets } = await w.keep(h.a, [
        { ...heads([]), lines: [columns, ...sold, ['FV-1', '2025-03-01', '52.123.456', 'Laura Gómez', '700', '10203040', 'Ana'], ['FV-2', '2025-02-01', '52123456', 'Laura Gómez', '800', '52123456', 'Laura Gómez'], ['FV-3', '2025-02-01', '99999999', 'Otro', '900', '52123456', 'Laura Gómez']] },
        products([['FV-1', 'A', 'Café', '1', '700', '10203040'], ['FV-10', 'B', 'Té', '1', '300', '52123456']], 'historical_sales', ['Factura', 'SKU', 'Producto', 'Cantidad', 'Total', 'Cédula vendedor']),
      ]);
      const first = await list(w, laura, { limit: 1 });
      expect(brief(first)).toEqual([['FV-1', '2025-03-01', '700.0000']]);
      const rest = await list(w, laura, { limit: 1, cursor: first.meta.next_cursor });
      expect(brief(rest)).toEqual([['FV-2', '2025-02-01', '800.0000']]);
      expect(rest.meta.next_cursor).toBeNull();
      // The seller of the lines is not whose sale it is.
      expect(linesOf(await detail(w, laura, first.data[0]))).toEqual([['A', 1, 700]]);
      await get(w, url(laura, `/${sets[0]}/2`)).expect(404);
      // What cannot be checked is not shown as theirs, and it is said.
      w.hooks.before = (name) => {
        if (name === 'GetObjectCommand') throw new Error('S3 down');
      };
      const down = await list(w, laura);
      expect(down.data).toEqual([]);
      expect(down.meta.notice).toContain('no pudimos comprobar');
    });
  });

  it('dos prefijos con el mismo número, día y cliente son dos compras', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      await w.keep(h.a, [
        products([
          ['FE', '9', '2025-03-01', '52123456', 'A', 'Café', '1', '1000'],
          ['FE', '9', '2025-03-01', '52123456', 'B', 'Té', '1', '500'],
          ['POS', '9', '2025-03-01', '52123456', 'C', 'Pan', '3', '300'],
        ], 'historical_sales', ['Prefijo', 'Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total']),
      ]);
      const body = await list(w, laura);
      expect(brief(body)).toEqual([['FE-9', '2025-03-01', '1500'], ['POS-9', '2025-03-01', '300']]);
      expect(linesOf(await detail(w, laura, body.data[0]))).toEqual([['A', 1, 1000], ['B', 1, 500]]);
      expect(linesOf(await detail(w, laura, body.data[1]))).toEqual([['C', 3, 300]]);
    });
  });

  it('la factura que está en las dos hojas sale una vez aunque su número esté escrito distinto; la de otro día con ese número no se pierde', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const sold = ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total'];
      await w.keep(h.a, [
        { ...heads([]), lines: [['Prefijo', 'Factura', 'Fecha', 'NIT cliente', 'Total'], ['FV', '120', '2025-03-01', '52123456', '300'], ['FV', '121', '2025-03-02', '52123456', '400']] },
        products([['FV-120', '2025-03-01', '52123456', 'A', 'Café', '1', '300'], ['fv 0121', '', '52123456', 'B', 'Té', '1', '400'], ['FV-120', '2024-03-01', '52123456', 'C', 'Pan', '1', '90']], 'historical_sales', sold),
      ]);
      const body = await list(w, laura);
      expect(brief(body)).toEqual([['FV-121', '2025-03-02', '400.0000'], ['FV-120', '2025-03-01', '300.0000'], ['FV-120', '2024-03-01', '90']]);
      expect(await Promise.all(body.data.map(async (p: any) => linesOf(await detail(w, laura, p))))).toEqual([[['B', 1, 400]], [['A', 1, 300]], [['C', 1, 90]]]);
    });
  });

  it('con la fecha solo en la primera fila es una sola compra, con todas sus líneas', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      await w.keep(h.a, [products([['FV-1', '2025-03-01', '52123456', 'A', 'Café', '1', '300'], ['FV-1', '', '52123456', 'B', 'Té', '1', '200']], 'historical_sales', ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total'])]);
      const body = await list(w, laura);
      expect(brief(body)).toEqual([['FV-1', '2025-03-01', '500']]);
      expect(await detail(w, laura, body.data[0])).toMatchObject({ date: '2025-03-01', total: '500', lines: [{ sku: 'A' }, { sku: 'B' }] });
    });
  });

  it('encuentra las líneas con ceros en el número y con el pedido antes de la factura; la cédula bajo «Documento» no se muestra como número', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      await w.keep(h.a, [heads([['FV-120', '2025-03-03', '52123456', 'Laura Gómez', '2500', 'Ana']]), products([['FV 0120', 'A', 'Café', '2', '', '']])]);
      await w.keep(h.a, [
        { ...heads([]), lines: [['Pedido', 'Factura', 'Fecha', 'NIT cliente', 'Total'], ['P-5', 'FV-1', '2025-03-02', '52123456', '100']] },
        products([['FV-1', 'B', 'Té', '1', '100', '100']]),
      ]);
      await w.keep(h.a, [heads([['FV-77', '2025-03-01', '52123456', 'Laura Gómez', '100', 'Ana']]), products([['P-9', 'FV-77', 'D', 'Pan', '1']], 'historical_sales', ['Pedido', 'Factura', 'SKU', 'Producto', 'Cantidad'])]);
      await w.keep(h.a, [{ ...heads([]), lines: [['Documento', 'Nombre', 'Fecha', 'Total'], ['52123456', 'Laura Gómez', '2025-02-01', '900']] }]);
      const { data } = await list(w, laura);
      expect(data.map((p: any) => p.number)).toEqual(['FV-120', 'FV-1', 'FV-77', null]);
      const skus = await Promise.all(data.map(async (p: any) => (await detail(w, laura, p)).lines.map((l: any) => l.sku)));
      expect(skus).toEqual([['A'], ['B'], ['D'], []]);
    });
  });

  it('una venta cuyo número tiene las cifras de su cédula no es una compra suya (QUI-1471, r15)', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      await w.keep(h.a, [
        heads([['FV-1', '2025-04-15', '52123456', 'Laura Gómez', '100', 'Ana']]),
        { table: SALES_TABLE, result: out, lines: [['Número', 'Fecha', 'Cliente', 'Total'], ['52123456', '2025-04-16', 'Pedro Ruiz', '200'], ['10234', '2025-04-17', 'Laura Gómez', '300']] },
      ]);
      expect(brief(await list(w, laura)).map(([number]: [string]) => number)).toEqual(['FV-1']);
    });
  });

  it('el NIT de una persona no busca la cédula de otra', async () => {
    await within(async (w, h) => {
      const one = await customer(h, h.a, '5212345', { verification_digit: '6' });
      await w.keep(h.a, [heads([['FV-1', '2025-03-01', '52123456', 'Otra persona', '300', 'Ana'], ['FV-2', '2025-03-01', '5212345-6', 'Laura Gómez', '300', 'Ana']])]);
      expect((await list(w, one)).data.map((p: any) => p.number)).toEqual(['FV-2']);
    });
  });

  it('una página inventada no se abre, y mirar un cliente sin compras también queda en auditoría', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const other = await customer(h, h.a, '10203040');
      await w.keep(h.a, [heads([1, 2, 3].map((n) => [`FV-${n}`, `2025-03-0${n}`, '52123456', 'Laura Gómez', '300', 'Ana']))]);
      const made = Buffer.from('9999-12-31:999999999:999999999').toString('base64url');
      await get(w, url(laura), { cursor: made }).expect(422);
      const { next_cursor } = (await list(w, laura, { limit: 1 })).meta;
      expect((await list(w, laura, { limit: 1, cursor: next_cursor })).data).toHaveLength(1);
      // It is of that customer only.
      await get(w, url(other), { cursor: next_cursor }).expect(422);
      expect((await list(w, other)).data).toEqual([]);
      expect((await w.audits('import.archive_searched')).map((a: any) => a.metadata.customer_id)).toEqual([laura, other]);
    });
  });

  it('avisa si el archivo no quedó completo, también sin compras; si no se sabe el total no lo inventa, y una fila perdida no pasa por vacía', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const other = await customer(h, h.a, '10203040');
      const { sets } = await w.keep(h.a, [products([['FV-1', '2025-03-01', '52123456', 'A', 'Café', '1', '1190'], ['FV-1', '2025-03-01', '52123456', 'B', 'Té', '2', '1190']], 'historical_sales', ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total'])]);
      const [purchase] = (await list(w, laura)).data;
      expect(purchase).toMatchObject({ total: null, note: expect.stringContaining('no deja claro') });
      expect(await detail(w, laura, purchase)).toMatchObject({ total: null, note: purchase.note, lines: [{ total: null }, { total: null }] });
      for (const [status, said] of [['writing', 'Todavía estamos guardando'], ['failed', 'No pudimos guardar todos']]) {
        await h.tx.import_archives.updateMany({ where: { id: sets[0], store_id: h.a.store_id }, data: { status } });
        expect((await list(w, laura)).meta.notice).toContain(said);
        // Still arriving, it may be of anybody; what failed for good is said to who has purchases in it.
        const nothing = (await list(w, other)).meta.notice;
        if (status === 'writing') expect(nothing).toContain(said);
        else expect(nothing).toBeUndefined();
      }
      // In the index and not in its object.
      await h.tx.import_archive_entries.updateMany({ where: { archive_id: sets[0], store_id: h.a.store_id, row_number: 2 }, data: { row_number: 900 } });
      expect((await list(w, laura)).data).toEqual([expect.objectContaining({ note: expect.stringContaining('No pudimos leer') })]);
      await get(w, url(laura, `/${sets[0]}/900`)).expect(404);
    });
  });

  describe('los productos son de esa compra, o no se muestran', () => {
    const SOLD = ['Factura', 'SKU', 'Producto', 'Cantidad', 'Total'];
    const AMBIGUOUS = expect.stringContaining('Hay más de una venta con este número');
    const opened = async (w: World, id: number) => {
      const { data } = await list(w, id);
      return Promise.all(
        data.map(async (p: any) => {
          const view = await detail(w, id, p);
          expect([view.number, view.date, view.total, view.note]).toEqual([p.number, p.date, p.total, p.note]);
          return [p.number, view.lines.map((l: any) => l.name), view.lines_note];
        }),
      );
    };

    it('dos libros con la misma factura «1»: cada cliente ve los suyos', async () => {
      await within(async (w, h) => {
        const [laura, other] = [await customer(h, h.a, '52123456'), await customer(h, h.a, '10203040')];
        await keepWorkbook(w, h, [
          ['Facturas', [SALES, ['1', '2024-03-01', '52123456', 'Laura', '300', 'Ana'], ['2', '2024-03-02', '52123456', 'Laura', '50', 'Ana']]],
          ['Detalle', [SOLD, ['1', 'CAFE', 'Café', '1', '200'], ['1', 'TE', 'Té', '1', '100'], ['2', 'PAN', 'Pan', '1', '50']]],
        ]);
        await keepWorkbook(w, h, [
          ['Facturas', [SALES, ['1', '2025-03-01', '10203040', 'Otro', '900', 'Ana'], ['2', '2025-03-02', '10203040', 'Otro', '80', 'Ana']]],
          ['Detalle', [SOLD, ['1', 'TV', 'Televisor', '1', '900'], ['2', 'RADIO', 'Radio', '1', '40'], ['2', 'PILAS', 'Pilas', '1', '40']]],
        ]);
        expect(await opened(w, laura)).toEqual([['2', ['Pan'], null], ['1', ['Café', 'Té'], null]]);
        expect(await opened(w, other)).toEqual([['2', ['Radio', 'Pilas'], null], ['1', ['Televisor'], null]]);
      });
    });

    it('en archivos sueltos de una importación nadie dice de cuál «1» son: lo avisa, y la que no se repite sí los trae', async () => {
      await within(async (w, h) => {
        const [laura, other] = [await customer(h, h.a, '52123456'), await customer(h, h.a, '10203040')];
        await w.keep(h.a, [
          heads([['1', '2024-03-01', '52123456', 'Laura', '300', 'Ana'], ['2', '2024-03-02', '52123456', 'Laura', '50', 'Ana']]),
          products([['1', 'CAFE', 'Café', '1', '300'], ['2', 'PAN', 'Pan', '1', '50']], 'historical_sales', SOLD),
          heads([['1', '2025-03-01', '10203040', 'Otro', '900', 'Ana']]),
          products([['1', 'TV', 'Televisor', '1', '900']], 'historical_sales', SOLD),
        ]);
        expect(await opened(w, laura)).toEqual([['2', ['Pan'], null], ['1', [], AMBIGUOUS]]);
        expect(await opened(w, other)).toEqual([['1', [], AMBIGUOUS]]);
      });
    });

    it('si el número vuelve a empezar cada año en el mismo libro, la fecha o el cliente de cada línea lo dice; sin ellos, avisa', async () => {
      await within(async (w, h) => {
        const [laura, other] = [await customer(h, h.a, '52123456'), await customer(h, h.a, '10203040')];
        const sales = heads([['1', '2024-03-01', '52123456', 'Laura', '300', 'Ana'], ['1', '2025-03-01', '10203040', 'Otro', '900', 'Ana']]);
        const { sets } = await w.keep(h.a, [sales, products([['1', 'CAFE', 'Café', '1', '300'], ['1', 'TV', 'Televisor', '1', '900']], 'historical_sales', SOLD)]);
        expect(await opened(w, laura)).toEqual([['1', [], AMBIGUOUS]]);
        expect(await opened(w, other)).toEqual([['1', [], AMBIGUOUS]]);
        const forget = (ids: number[]) => h.tx.import_archive_entries.updateMany({ where: { archive_id: { in: ids }, store_id: h.a.store_id }, data: { state: 'erased' } });
        await forget(sets);
        const dated = await w.keep(h.a, [sales, products([['1', '2024-03-01', 'CAFE', 'Café', '1', '200'], ['1', '', 'TE', 'Té', '1', '100'], ['1', '2025-03-01', 'TV', 'Televisor', '1', '900']], 'historical_sales', ['Factura', 'Fecha', 'SKU', 'Producto', 'Cantidad', 'Total'])]);
        expect(await opened(w, laura)).toEqual([['1', ['Café', 'Té'], null]]);
        expect(await opened(w, other)).toEqual([['1', ['Televisor'], null]]);
        await forget(dated.sets);
        await w.keep(h.a, [sales, products([['1', '52123456', 'CAFE', 'Café', '1', '300'], ['1', '10203040', 'TV', 'Televisor', '1', '900']], 'historical_sales', ['Factura', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total'])]);
        expect(await opened(w, laura)).toEqual([['1', ['Café'], null]]);
        expect(await opened(w, other)).toEqual([['1', ['Televisor'], null]]);
      });
    });

    it('la devolución de esa factura no tapa lo que se vendió; dos hojas que no dicen lo mismo, tampoco se adivinan', async () => {
      await within(async (w, h) => {
        const laura = await customer(h, h.a, '52123456');
        const sold = products([['FV-1', 'CAFE', 'Café', '1', '100'], ['FV-1', 'TE', 'Té', '1', '200']], 'historical_sales', SOLD);
        await w.keep(h.a, [heads([['FV-1', '2025-03-01', '52123456', 'Laura', '300', 'Ana']]), sold, products([['FV-1', 'TE', 'Té', '-1', '-200']], 'inventory_movements', SOLD)]);
        await w.keep(h.a, [heads([['FV-2', '2025-02-01', '52123456', 'Laura', '300', 'Ana']]), products([['FV-2', 'CAFE', 'Café', '3', '300']], 'historical_sales', SOLD), products([['FV-2', 'TE', 'Té', '1', '300']], 'historical_sales', SOLD)]);
        await w.keep(h.a, [heads([['FV-3', '2025-01-01', '52123456', 'Laura', '300', 'Ana']]), products([['FV-3', 'CAFE', 'Café', '3', '300']], 'historical_sales', SOLD), products([['FV-3', 'CAFE', 'Café', '3']], 'historical_sales', SOLD.slice(0, 4))]);
        expect(await opened(w, laura)).toEqual([['FV-1', ['Café', 'Té'], null], ['FV-2', [], AMBIGUOUS], ['FV-3', ['Café'], null]]);
      });
    });
  });

  describe('con hojas que traen devoluciones (cascada y escritor reales)', () => {
    const SOLD = ['Factura', 'SKU', 'Producto', 'Cantidad', 'Total'];
    const FACTURAS: [string, unknown[][]] = ['Facturas', [SALES, ['FV-1', '2025-03-01', '52123456', 'Laura', '300', 'Ana'], ['FV-2', '2025-02-01', '52123456', 'Laura', '50', 'Ana']]];
    const DETALLE: [string, unknown[][]] = ['Detalle', [SOLD, ['FV-1', 'CAFE', 'Café', '1', '100'], ['FV-1', 'TE', 'Té', '1', '200'], ['FV-2', 'PAN', 'Pan', '1', '50']]];
    const names = async (w: World, id: number) => {
      const body = await list(w, id);
      return Promise.all(body.data.map(async (p: any) => {
        const view = await detail(w, id, p);
        expect([view.date, view.total, view.note]).toEqual([p.date, p.total, p.note]);
        return [p.number, p.date, p.total, view.lines.map((l: any) => l.name), view.lines_note];
      }));
    };
    const EXPECTED = [['FV-1', '2025-03-01', '300.0000', ['Café', 'Té'], null], ['FV-2', '2025-02-01', '50.0000', ['Pan'], null]];

    // Without its price nobody is asked about it: on its own it already was of past sales.
    const PRICED = [...SOLD, 'Precio unitario'];
    it.each<[string, string, string[], Record<string, string>]>([
      ['sin preguntar', 'historical_sales', SOLD, {}],
      ['elegida como ventas', 'historical_sales', PRICED, { Devoluciones: 'unsupported:historical_sales' }],
      ['elegida como movimientos', 'inventory_movements', PRICED, { Devoluciones: 'unsupported:inventory_movements' }],
    ])('la factura devuelta muestra lo que se vendió, con «Devoluciones» %s', async (_, kind, headers, answers) => {
      await within(async (w, h) => {
        const laura = await customer(h, h.a, '52123456');
        const { kinds } = await keepWorkbook(w, h, [FACTURAS, DETALLE, ['Devoluciones', [headers, ['FV-1', 'TE', 'Té', '-1', '-200', '200'].slice(0, headers.length)]]], answers);
        expect(kinds).toEqual(['historical_sales', 'historical_sales', kind]);
        expect(await names(w, laura)).toEqual(EXPECTED);
      });
    });

    it('una devolución con fecha y cliente no sale como otra compra, ni suma ni tapa la original', async () => {
      await within(async (w, h) => {
        const laura = await customer(h, h.a, '52123456');
        const returned: [string, unknown[][]] = ['Devoluciones', [['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total'], ['FV-1', '2025-03-09', '52123456', 'TE', 'Té', '1', '200']]];
        const { kinds } = await keepWorkbook(w, h, [FACTURAS, DETALLE, returned]);
        expect(kinds).toEqual(['historical_sales', 'historical_sales', 'historical_sales']);
        expect(await names(w, laura)).toEqual(EXPECTED);
        const { id } = await h.tx.import_archives.findFirstOrThrow({ where: { store_id: h.a.store_id, name: 'Devoluciones' }, select: { id: true } });
        await get(w, url(laura, `/${id}/2`)).expect(404);
      });
    });
  });

  describe('una hoja de ventas que menciona devoluciones es de ventas', () => {
    const ROW = ['FV-1', '2025-03-01', '52123456', 'Laura', '300', 'Ana'];
    /** The name of a sheet is only kept from a workbook. */
    const keep = async (w: World, h: TwoStoreHarness, name: string, columns: string[], rows: string[][]) =>
      expect((await keepWorkbook(w, h, [[name, [columns, ...rows]]])).kinds).toEqual(['historical_sales']);

    it.each<[string, string[], string[]]>([
      ['Hoja1', ['Recibido', 'Valor devuelto'], ['500', '200']],
      ['Hoja1', ['Fecha devolución'], ['2025-03-08']],
      ['Hoja1', ['Motivo devolución'], ['']],
      ['Hoja1', ['Valor devolución'], ['0']],
      ['Cambios de aceite', [], []],
      ['Ventas 2024 y devoluciones', [], []],
      ['Ventas netas sin devoluciones', [], []],
    ])('«%s» con %j: la compra está en la lista y se abre', async (name, headers, cells) => {
      await within(async (w, h) => {
        const laura = await customer(h, h.a, '52123456');
        await keep(w, h, name, [...SALES, ...headers], [[...ROW, ...cells]]);
        const { data, meta } = await list(w, laura);
        expect([brief({ data }), data[0]?.note, meta?.notice]).toEqual([[['FV-1', '2025-03-01', '300.0000']], null, undefined]);
        expect(await detail(w, laura, data[0])).toMatchObject({ number: 'FV-1', total: '300.0000', note: null });
      });
    });

    it('si todas sus filas son devoluciones no salen como compras, y se dice', async () => {
      await within(async (w, h) => {
        const laura = await customer(h, h.a, '52123456');
        await keep(w, h, 'Hoja3', [...SALES, 'Motivo devolución'], [[...ROW, 'Dañado']]);
        const { data, meta } = await list(w, laura);
        expect([data, meta.notice]).toEqual([[], expect.stringContaining('«Hoja3»')]);
        const { id } = await h.tx.import_archives.findFirstOrThrow({ where: { store_id: h.a.store_id, name: 'Hoja3' }, select: { id: true } });
        await get(w, url(laura, `/${id}/2`)).expect(404);
        // Nothing of the other customer is there.
        expect((await list(w, await customer(h, h.a, '10203040'))).meta?.notice).toBeUndefined();
      });
    });

    it('si solo algunas filas dicen que volvieron, la compra se ve con ese aviso y sin adivinar su total', async () => {
      await within(async (w, h) => {
        const laura = await customer(h, h.a, '52123456');
        const columns = ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total', 'Motivo devolución'];
        await keep(w, h, 'Hoja3', columns, [
          ['FV-1', '2025-03-01', '52123456', 'A', 'Café', '1', '100', ''],
          ['FV-1', '2025-03-01', '52123456', 'B', 'Té', '1', '200', 'Dañado'],
          ['FV-2', '2025-02-01', '52123456', 'C', 'Pan', '1', '50', ''],
        ]);
        const { data } = await list(w, laura);
        expect(data.map((p: any) => [p.number, p.total, p.note])).toEqual([['FV-1', null, expect.stringContaining('se devolvió')], ['FV-2', '50', null]]);
        const view = await detail(w, laura, data[0]);
        expect([view.total, view.note, linesOf(view)]).toEqual([null, data[0].note, [['A', 1, 100], ['B', 1, 200]]]);
      });
    });
  });

  it('un cliente con 2.000 facturas en dos hojas que traen su documento ve la lista sin esperar', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const INVOICES = 2_000;
      const head: string[][] = [];
      const sold: string[][] = [];
      for (let n = 1; n <= INVOICES; n += 1) {
        const date = `2025-${String((n % 12) + 1).padStart(2, '0')}-${String((n % 28) + 1).padStart(2, '0')}`;
        head.push([`FV-${n}`, date, '52123456', 'Laura', '3000', 'Ana']);
        for (const sku of ['A', 'B', 'C']) sold.push([`FV-${n}`, date, '52123456', sku, `Producto ${sku}`, '1', '1000']);
      }
      await w.keep(h.a, [heads(head), products(sold, 'historical_sales', ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total'])]);
      // The database stops it, so that a slow one does not go on for minutes.
      await h.tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '5s'`);
      const seen: any[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 3; page += 1) {
        const body = await list(w, laura, { limit: 20, ...(cursor ? { cursor } : {}) });
        seen.push(...body.data);
        cursor = body.meta.next_cursor;
      }
      // Each one once, and only the ones of the sheet of sales.
      expect(new Set(seen.map((p) => p.number)).size).toBe(60);
      expect(new Set(seen.map((p) => p.archive_id)).size).toBe(1);
      expect(seen.every((p) => p.total === '3000.0000')).toBe(true);
    });
  });

  it('una venta sin número sale aunque ese día haya otra factura del cliente en la hoja de ventas', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      await w.keep(h.a, [
        heads([['FV-1', '2025-03-01', '52123456', 'Laura', '300', 'Ana'], ['FV-2', '2025-03-01', '10203040', 'Otro', '80', 'Ana']]),
        products([
          ['FV-1', '2025-03-01', '52123456', 'A', 'Café', '1', '300'],
          ['FV-2', '2025-03-01', '10203040', 'B', 'Pan', '1', '80'],
          ['', '2025-03-01', '52123456', 'C', 'Té', '1', '999'],
        ], 'historical_sales', ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total']),
      ]);
      const { data } = await list(w, laura);
      expect(brief({ data }).sort()).toEqual([[null, '2025-03-01', '999'], ['FV-1', '2025-03-01', '300.0000']].sort());
      const loose = data.find((p: any) => p.number === null);
      expect((await detail(w, laura, loose)).lines.map((l: any) => l.name)).toEqual(['Té']);
    });
  });

  it('una compra de más de 500 productos dice por qué no tiene total', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const rows = Array.from({ length: 600 }, (_, i) => ['FV-1', '2025-03-01', '52123456', `S-${i}`, `Producto ${i}`, '1', String(100 + i)]);
      await w.keep(h.a, [products(rows, 'historical_sales', ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total'])]);
      const { data } = await list(w, laura);
      expect(data).toMatchObject([{ number: 'FV-1', total: null, note: expect.stringContaining('más de 500 productos') }]);
      const view = await detail(w, laura, data[0]);
      expect([view.total, view.note, view.lines.length]).toEqual([null, data[0].note, 500]);
      expect(view.lines_note).toContain('los primeros 500');
    });
  });

  describe('en una sola hoja, otra factura con el mismo número no se suma', () => {
    const columns = ['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'SKU', 'Producto', 'Cantidad', 'Total'];
    const LOOSE = 'no deja claro si son de esta compra';
    const other = ['7', '2025-03-01', '10203040', 'Otro', 'PAN', 'Pan', '1', '50'];
    /** `[number, date, total, products]` of each one, and that the list and the detail say the same. */
    const seen = async (rows: string[][], headers = columns) => {
      let found: any[] = [];
      await within(async (w, h) => {
        const laura = await customer(h, h.a, '52123456');
        await w.keep(h.a, [products(rows, 'historical_sales', headers)]);
        const { data } = await list(w, laura);
        found = await Promise.all(data.map(async (p: any) => {
          const view = await detail(w, laura, p);
          expect([view.number, view.date, view.total, view.note]).toEqual([p.number, p.date, p.total, p.note]);
          return [p.number, p.date, p.total, view.lines.map((l: any) => l.name), p.note];
        }));
      });
      return found;
    };
    const apart = (rows: string[][]) => rows.flatMap((row) => [row, other]);
    const without = (at: number, rows: string[][]) => rows.map((row) => row.filter((_, i) => i !== at));

    const CASH = [['1', '2025-03-01', '52123456', 'Laura Gómez', 'CAFE', 'Café', '1', '300'], ['1', '2025-03-01', '', 'Consumidor final', 'TV', 'Televisor', '1', '900'], ['1', '2025-03-01', '', '', 'HDMI', 'Cable', '1', '20']];
    it.each<[string, string[][]]>([['seguidas', CASH], ['separadas', [CASH[0], other, CASH[1], CASH[2]]]])('dos cajas, el mismo «1» y el mismo día, con sus filas %s: la de consumidor final no es de Laura', async (_, rows) => {
      expect(await seen(rows)).toEqual([['1', '2025-03-01', '300', ['Café'], null]]);
    });

    it('si nada dice de quién es esa fila, no se suma y se avisa', async () => {
      const nameless = without(3, CASH.slice(0, 2));
      expect(await seen([nameless[0], without(3, [other])[0], nameless[1]], without(3, [columns])[0])).toEqual([['1', '2025-03-01', null, ['Café'], expect.stringContaining(LOOSE)]]);
    });

    const YEARS = [
      ['1', '2024-03-01', '52123456', 'Laura', 'CAFE', 'Café', '1', '300'], ['1', '', '', '', 'TE', 'Té', '1', '100'],
      ['1', '2025-03-01', '10203040', 'Otro', 'TV', 'Televisor', '1', '900'], ['1', '', '', '', 'CTRL', 'Control', '1', '80'],
    ];
    it('el número vuelve a empezar cada año y solo la primera fila trae cliente y fecha: cada una con lo suyo', async () => {
      const whole = [['1', '2024-03-01', '400', ['Café', 'Té'], null]];
      expect(await seen(YEARS)).toEqual(whole);
      expect(await seen([YEARS[0], YEARS[1], other, YEARS[2], YEARS[3]])).toEqual(whole);
      expect(await seen([YEARS[2], YEARS[3], YEARS[0], YEARS[1]])).toEqual(whole);
    });
    it('esas mismas filas, separadas: no se sabe de cuál son, y se avisa', async () => {
      expect(await seen(apart(YEARS))).toEqual([['1', '2024-03-01', null, ['Café'], expect.stringContaining(LOOSE)]]);
    });

    it('las dos de Laura, de otro año, con la fecha solo en la primera fila: dos compras completas', async () => {
      const rows = YEARS.map((row) => [row[0], row[1], '52123456', 'Laura', ...row.slice(4)]);
      expect(await seen(rows)).toEqual([['1', '2025-03-01', '980', ['Televisor', 'Control'], null], ['1', '2024-03-01', '400', ['Café', 'Té'], null]]);
    });

    it('una factura normal con el cliente solo en la primera fila sigue completa', async () => {
      const normal = [['FV-1', '2025-03-01', '52123456', 'Laura', 'A', 'Café', '1', '300'], ['FV-1', '2025-03-01', '', '', 'B', 'Té', '1', '100'], ['FV-1', '', '', '', 'C', 'Pan', '1', '50'], ['FV-2', '2025-03-01', '10203040', 'Otro', 'D', 'Miel', '1', '9']];
      expect(await seen(normal)).toEqual([['FV-1', '2025-03-01', '450', ['Café', 'Té', 'Pan'], null]]);
      // Also when it says neither how many nor at what price.
      const short = ['Factura', 'Fecha', 'NIT cliente', 'Producto', 'Total'];
      expect(await seen(normal.map((row) => [row[0], row[1], row[2], row[5], row[7]]), short)).toEqual([['FV-1', '2025-03-01', '450', ['Café', 'Té', 'Pan'], null]]);
    });

    it('una fila sin número con el nombre de otro cliente es de otra venta', async () => {
      expect(await seen([CASH[0], ['', '', '', '', 'TE', 'Té', '1', '100'], ['', '', '', 'Consumidor final', 'TV', 'Televisor', '1', '900']])).toEqual([['1', '2025-03-01', '400', ['Café', 'Té'], null]]);
    });
  });

  it('con varios totales muestra el de la venta en la lista y al abrirla, no el costo ni el bruto; si ninguno es claro, lo dice', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const own = ['Factura', 'Fecha', 'NIT cliente'];
      const keep = (n: number, columns: string[], cells: string[], lines: string[][]) =>
        w.keep(h.a, [{ ...heads([]), lines: [[...own, ...columns], [`FV-${n}`, `2025-03-0${n}`, '52123456', ...cells]] }, products(lines.map((line) => [`FV-${n}`, ...line]), 'historical_sales', ['Factura', 'SKU', 'Producto', 'Cantidad', 'Total'])]);
      await keep(4, ['Total costo', 'Total venta', 'Utilidad'], ['600', '1190', '590'], [['A', 'Café', '1', '1000'], ['B', 'Té', '1', '190']]);
      // The same total in every row is the one of the sale: its sheet of sales says it.
      await keep(3, ['Total bruto', 'IVA', 'Total'], ['1000', '190', '1190'], [['A', 'Café', '1', '1190'], ['B', 'Té', '1', '1190']]);
      const { sets } = await keep(2, ['Total bruto', 'Total descuentos', 'Total IVA'], ['1000', '0', '190'], [['A', 'Café', '1', '1190']]);
      const { data } = await list(w, laura);
      expect(brief({ data })).toEqual([['FV-4', '2025-03-04', '1190.0000'], ['FV-3', '2025-03-03', '1190.0000'], ['FV-2', '2025-03-02', null]]);
      expect(data[2]).toMatchObject({ archive_id: sets[0], note: expect.stringContaining('varios totales') });
      const views = await Promise.all(data.map((p: any) => detail(w, laura, p)));
      expect(views.map((v) => [v.number, v.date, v.total, v.note])).toEqual(data.map((p: any) => [p.number, p.date, p.total, p.note]));
      expect(views.map(linesOf)).toEqual([[['A', 1, 1000], ['B', 1, 190]], [['A', 1, null], ['B', 1, null]], [['A', 1, 1190]]]);
      // Without its object, the cost is not shown as the total.
      w.hooks.before = (name) => {
        if (name === 'GetObjectCommand') throw new Error('S3 down');
      };
      expect((await list(w, laura)).data.map((p: any) => [p.total, p.note])).toEqual([null, null, null].map((total) => [total, expect.stringContaining('No pudimos leer')]));
    });
  });

  it('el producto enlazado es el que está activo, no uno archivado con su mismo SKU; y la fecha de la lista no se pierde al abrirla', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const product = (name: string, state: string) => h.insert('products', { store_id: h.a.store_id, name, slug: name.toLowerCase().replace(/ /g, '-'), sku: 'A', state } as any);
      const active = await product('Café nuevo', 'active');
      await product('Café viejo', 'archived');
      const only = await h.insert('products', { store_id: h.a.store_id, name: 'Té viejo', slug: 'te-viejo', sku: 'B', state: 'archived' } as any);
      await w.keep(h.a, [
        products([['FV-1', '2025-03-01', '52123456', 'Combo', '300'], ['FV-2', '2025-02-01', '52123456', 'Mesa', '80'], ['FV-2', '2025-02-01', '52123456', 'Silla', '20']], 'historical_sales', ['Factura', 'Fecha', 'NIT cliente', 'Producto', 'Total']),
      ]);
      await w.keep(h.a, [
        products([['FV-9', '2025-01-01', '52123456', 'Combo', '300']], 'historical_sales', ['Factura', 'Fecha', 'NIT cliente', 'Producto', 'Total']),
        products([['FV-9', 'A', 'Café', '1', '200'], ['FV-9', 'B', 'Té', '1', '100']], 'historical_sales', ['Factura', 'SKU', 'Producto', 'Cantidad', 'Total']),
      ]);
      const { data } = await list(w, laura);
      expect(brief({ data })).toEqual([['FV-1', '2025-03-01', '300.0000'], ['FV-2', '2025-02-01', '100'], ['FV-9', '2025-01-01', '300.0000']]);
      const views = await Promise.all(data.map((p: any) => detail(w, laura, p)));
      expect(views.map((v) => v.date)).toEqual(data.map((p: any) => p.date));
      expect(views[2].lines.map((l: any) => l.product)).toEqual([{ id: active, name: 'Café nuevo' }, { id: only, name: 'Té viejo' }]);
    });
  });

  it('una factura que nombra sus productos sin cantidad ni precio es una sola compra, con todos', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const columns = ['Factura', 'Fecha', 'NIT cliente', 'Producto', 'Total'];
      await w.keep(h.a, [products([['FV-1', '2025-03-02', '52123456', 'Café', '1000'], ['FV-1', '2025-03-02', '52123456', 'Té', '500'], ['FV-2', '2025-03-01', '52123456', 'Pan', '80'], ['FV-3', '2025-03-01', '10203040', 'Queso', '70']], 'historical_sales', columns)]);
      // Only its first row has the number.
      await w.keep(h.a, [products([['FV-8', '2024-03-02', '52123456', 'Miel', '30'], ['', '', '', 'Arroz', '20'], ['FV-9', '2024-03-01', '10203040', 'Sal', '5']], 'historical_sales', columns)]);
      // One row per sale, as always.
      await w.keep(h.a, [products([['FV-6', '2023-03-02', '52123456', 'Mesa', '900'], ['FV-7', '2023-03-01', '52123456', 'Silla', '400']], 'historical_sales', columns)]);
      const { data } = await list(w, laura);
      expect(brief({ data })).toEqual([['FV-1', '2025-03-02', '1500'], ['FV-2', '2025-03-01', '80.0000'], ['FV-8', '2024-03-02', '50'], ['FV-6', '2023-03-02', '900.0000'], ['FV-7', '2023-03-01', '400.0000']]);
      const views = await Promise.all(data.map((p: any) => detail(w, laura, p)));
      expect(views.map((v) => v.total)).toEqual(data.map((p: any) => p.total));
      expect(views.map((v) => v.lines.map((l: any) => [l.name, l.total]))).toEqual([[['Café', 1000], ['Té', 500]], [['Pan', 80]], [['Miel', 30], ['Arroz', 20]], [['Mesa', 900]], [['Silla', 400]]]);
      expect(views.map((v) => v.lines_note)).toEqual([null, null, null, null, null]);
    });
  });

  it('las filas que repiten el cliente y dejan el número en blanco no salen además como otra compra', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const columns = ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Total'];
      const next = (date: string) => products([['FV-1', '2025-03-01', '52123456', 'A', 'Café', '1', '300'], ['', date, '52123456', 'B', 'Té', '1', '200'], ['', '', '', 'C', 'Pan', '1', '50'], ['', date, '52123456', 'D', 'Miel', '1', '10']], 'historical_sales', columns);
      for (const date of ['2025-03-01', '']) {
        const { sets } = await w.keep(h.a, [next(date)]);
        const { data } = await list(w, laura);
        expect(brief({ data })).toEqual([['FV-1', '2025-03-01', '560']]);
        expect((await detail(w, laura, data[0])).lines).toHaveLength(4);
        await h.tx.import_archive_entries.updateMany({ where: { archive_id: { in: sets }, store_id: h.a.store_id }, data: { state: 'erased' } });
      }
      // Of another day, it is a sale without a number.
      await w.keep(h.a, [products([['FV-1', '2025-03-01', '52123456', 'A', 'Café', '1', '300'], ['', '2025-04-01', '52123456', 'B', 'Té', '1', '200']], 'historical_sales', columns)]);
      expect(brief(await list(w, laura))).toEqual([[null, '2025-04-01', '200'], ['FV-1', '2025-03-01', '300']]);
    });
  });

  it('dos exportaciones que se cruzan muestran la misma factura una vez, la que trae sus productos; la que cambió sale aparte', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const first = ['FV-1', '2025-03-01', '52123456', 'Laura', '300', 'Ana'];
      await w.keep(h.a, [heads([first]), products([['FV-1', 'A', 'Café', '1', '300', '300']])]);
      await w.keep(h.a, [heads([first, ['FV-2', '2025-04-01', '52123456', 'Laura', '400', 'Ana']])]);
      await w.keep(h.a, [heads([['FV-2', '2025-04-01', '52123456', 'Laura', '900', 'Ana']])]);
      // Both in the same import: it is one sale, and its products are of nobody else.
      const old = ['FV-0', '2025-01-01', '52123456', 'Laura', '70', 'Ana'];
      await w.keep(h.a, [heads([old]), heads([old, ['FV-5', '2025-01-01', '10203040', 'Otro', '5', 'Ana']]), products([['FV-0', 'P', 'Pan', '1', '70', '70']])]);
      const body = await list(w, laura);
      expect(brief(body)).toEqual([['FV-2', '2025-04-01', '900.0000'], ['FV-2', '2025-04-01', '400.0000'], ['FV-1', '2025-03-01', '300.0000'], ['FV-0', '2025-01-01', '70.0000']]);
      expect(linesOf(await detail(w, laura, body.data[3]))).toEqual([['P', 1, 70]]);
      expect(linesOf(await detail(w, laura, body.data[2]))).toEqual([['A', 1, 300]]);
      // By pages, none is lost nor repeated.
      const seen: unknown[] = [];
      for (let cursor: string | undefined = '', page = 0; cursor !== undefined && page < 9; page += 1) {
        const one = await list(w, laura, { limit: 1, ...(cursor ? { cursor } : {}) });
        seen.push(...brief(one));
        cursor = one.meta.next_cursor ?? undefined;
      }
      expect(seen).toEqual(brief(body));
    });
  });

  it('dice qué falta: el total que el archivo no trae, el de cada producto que no se entiende, y las ventas que aún se guardan', async () => {
    await within(async (w, h) => {
      const laura = await customer(h, h.a, '52123456');
      const run = await h.createRun(h.a, { archive_status: 'pending' });
      expect((await list(w, laura)).meta.notice).toBeUndefined();
      await h.tx.import_tables.updateMany({ where: { run_id: run.id, store_id: run.store_id }, data: { unsupported_kind: 'historical_sales' } });
      expect(await list(w, laura)).toMatchObject({ data: [], meta: { notice: expect.stringContaining('Todavía estamos guardando') } });
      await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { archive_status: 'complete' } });

      await w.keep(h.a, [heads([['FV-1', '2025-03-02', '52123456', 'Laura', '900', 'Ana']]), products([['FV-1', 'A', 'Café', '1', '', '250'], ['FV-1', 'B', 'Té', '1', '', '250']])]);
      await w.keep(h.a, [products([['FV-2', '2025-03-01', '52123456', 'A', 'Café', '1'], ['FV-2', '2025-03-01', '52123456', 'B', 'Té', '1']], 'historical_sales', ['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad'])]);
      const { data } = await list(w, laura);
      expect(data.map((p: any) => [p.number, p.total, p.note])).toEqual([['FV-1', '900.0000', null], ['FV-2', null, 'No encontramos el total de esta compra en el archivo.']]);
      expect(await detail(w, laura, data[0])).toMatchObject({ note: null, lines: [{ total: null }, { total: null }], lines_note: expect.stringContaining('no deja claro') });
      expect(await detail(w, laura, data[1])).toMatchObject({ note: data[1].note, lines_note: null });
    });
  });
});
