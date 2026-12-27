/* eslint-disable @typescript-eslint/no-explicit-any */
import type { VendixHttpException } from '@common/errors';
import { ErrorCodes, VendixHttpException as HttpError } from '@common/errors';
import { ResponseService } from '@common/responses/response.service';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportsController } from '../imports.controller';
import { parseImportVexRowReservation } from '../runs/import-run-events';
import { asUser } from '../staging/testing/staging-memory.double';
import { agentImportRowsKey } from './agent-import-counter.service';
import type { ImportAgentCaller } from './agent-caller';
import { ANA, customers, failure, world } from './testing/import-tools-world';

/**
 * u5-12a (§10.3, regla D7). Como dueño o administrador en Vex, quiero confirmar
 * en el chat las cargas chicas y sin riesgo, y que las demás me lleven al
 * Importador con el motivo y el enlace, sin que se escriba nada.
 */
const VEX: ImportAgentCaller = { agent_key: 'vex', conversation_id: 77 };
const KEY = agentImportRowsKey(1, 77);
type World = ReturnType<typeof world>;

const fields = (...names: string[]) => names.map((field, column_index) => ({ column_index, header: field, field, decided_by: 'rule' }));
const STOCK = {
  target_key: 'products', movement: 'create',
  column_map: [...fields('name', 'sku'), { column_index: 2, header: 'Cantidad', field: 'quantity', decided_by: 'user', movement: 'initial_stock' }],
};
const products = (n: number) => Array.from({ length: n }, (_, i) => [`Producto ${i}`, `P-${i}`, '5']);

const evaluate = (w: World, run: any, conversation: number | null = 77) =>
  asUser(ANA, async () => w.eligibility.evaluate(await w.access.authored(run.public_id), conversation));
const confirm = (w: World, run: any, caller = VEX, body: Record<string, unknown> = {}) =>
  asUser(ANA, () => w.eligibility.confirm(run.public_id, { revision: run.revision, ...body }, caller));
const refused = async (promise: Promise<unknown>) => {
  const error = await failure(promise);
  expect([error.getStatus(), error.errorCode]).toEqual([409, 'IMPORT_VEX_HANDOFF_REQUIRED']);
  return (error.getResponse() as any) as { message: string; details: { reason: string; handoff: { public_id: string; url: string } } };
};

describe('ImportVexEligibility', () => {
  useImportScope();

  it('500 filas se confirman y 501 van por enlace; las excluidas y omitidas no cuentan', async () => {
    const w = world();
    const { run: big } = await w.ready(customers(501));
    expect(await evaluate(w, big)).toMatchObject({ rows: 501, handoff: { reason: 'rows', message: 'Son 501 filas: más de las 500 que puedo confirmar aquí' } });
    const answer = await refused(confirm(w, big));
    expect(answer.details).toEqual({
      reason: 'rows',
      handoff: { public_id: big.public_id, url: `/admin/settings/imports/${big.public_id}?from=vex&conversation=77` },
    });
    expect(w.launcher.launch).not.toHaveBeenCalled();
    expect(w.redis.values.size).toBe(0);

    Object.assign(w.db.rows('import_staging_rows', {})[0], { excluded: true });
    expect(await evaluate(w, big)).toMatchObject({ rows: 500, handoff: null });
    expect(await confirm(w, big)).toMatchObject({ status: 'queued' });
    expect(w.redis.values.get(KEY)).toBe(500);
  });

  it('300 empleados nuevos, 300 precios que cambian o 20 gastos se confirman en el chat (D13, SP30)', async () => {
    for (const [rows, table] of [
      [customers(300), { target_key: 'employees', movement: 'create', column_map: fields('first_name', 'document_number', 'email') }],
      [products(300), { target_key: 'products', movement: 'price_update', column_map: fields('name', 'sku') }],
      [Array.from({ length: 20 }, (_, i) => [`Gasto ${i}`, '1000', '2026-12-01']), { target_key: 'expenses', movement: 'create', column_map: fields('description', 'amount', 'date') }],
    ] as const) {
      const w = world();
      const { run } = await w.ready(rows as string[][], table as any);
      expect(await evaluate(w, run)).toMatchObject({ rows: rows.length, handoff: null });
      expect(await confirm(w, run)).toMatchObject({ status: 'queued' });
    }
  });

  it.each([
    ['stock embebido en Productos', 'stock', products(100), STOCK],
    ['50 seriales', 'stock', Array.from({ length: 50 }, (_, i) => [`IMEI-${i}`, 'P-1', '']), { target_key: 'serial_numbers', movement: 'create', column_map: fields('serial_number', 'sku') }],
    ['contabilidad', 'accounting', [['110505', 'Caja', '']], { target_key: 'chart_of_accounts', movement: 'chart_upsert', column_map: fields('code', 'name') }],
    ['una tabla leída de una foto', 'ai_review', customers(10), { table_key: 'ai-1' }],
    ['una tabla sin su dato obligatorio', 'layout', customers(3), { column_map: fields('document_number') }],
  ])('%s → enlace, y no se escribe nada', async (_name, reason, rows, table) => {
    const w = world();
    const { run } = await w.ready(rows as string[][], table as any);
    expect((await refused(confirm(w, run))).details.reason).toBe(reason);
    expect(w.db.rows('import_runs', { id: run.id })[0].status).toBe('ready');
    expect([w.launcher.launch.mock.calls.length, w.redis.values.size]).toEqual([0, 0]);
  });

  it('«Cantidad» vacía en toda la tabla no es inventario; con un solo valor, sí', async () => {
    const w = world();
    const { run } = await w.ready(products(20).map(([name, sku]) => [name, sku, '']), STOCK);
    expect(await evaluate(w, run)).toMatchObject({ rows: 20, handoff: null });
    const { run: one } = await w.ready(products(20).map(([name, sku], i) => [name, sku, i === 19 ? '5' : '']), STOCK);
    expect((await evaluate(w, one)).handoff).toEqual({ reason: 'stock', message: 'Incluye inventario de 20 filas' });
    expect(await confirm(w, run)).toMatchObject({ status: 'queued' });
  });

  it('una carga que volvió a «Listo» sin escribir no se bloquea con su propia reserva ni la cuenta dos veces', async () => {
    const w = world();
    const { run } = await w.ready(customers(300));
    await confirm(w, run);
    // The worker died before its first page: the reconciler leaves it `ready`, with its reservation.
    const row = w.db.rows('import_runs', { id: run.id })[0];
    Object.assign(row, { status: 'ready' });
    expect(w.redis.values.get(KEY)).toBe(300);
    expect(await evaluate(w, row)).toMatchObject({ rows: 300, handoff: null });
    // Another load of the conversation still counts those rows.
    const { run: other } = await w.ready(products(300), { ...STOCK, column_map: fields('name', 'sku') });
    expect((await evaluate(w, other)).handoff?.reason).toBe('rows');

    expect(await confirm(w, row)).toMatchObject({ status: 'queued' });
    expect(w.redis.values.get(KEY)).toBe(300);
    expect(parseImportVexRowReservation(w.db.rows('import_runs', { id: run.id })[0].vex_row_reservation)).toMatchObject({ key: KEY, reserved: 300 });
  });

  it('Vex confirma 300, vuelve a «Lista» y la persona carga desde la pantalla: la conversación recupera las 300', async () => {
    const w = world();
    const { run } = await w.ready(customers(300));
    await confirm(w, run);
    const row = w.db.rows('import_runs', { id: run.id })[0];
    Object.assign(row, { status: 'ready' });
    expect(w.redis.values.get(KEY)).toBe(300);

    // What the screen calls: no assistant, so no rule and no counter.
    expect(await asUser(ANA, () => w.lifecycle.confirm(row.public_id as string, { revision: row.revision as number }))).toMatchObject({ status: 'queued' });
    expect(await w.counter.used(1, 77)).toBe(0);
    expect(parseImportVexRowReservation(w.db.rows('import_runs', { id: run.id })[0].vex_row_reservation)).toBeNull();
    // And the end of that load does not take anything else away.
    const { run: next } = await w.ready(products(300), { ...STOCK, column_map: fields('name', 'sku') });
    expect(await confirm(w, next)).toMatchObject({ status: 'queued' });
    expect(w.redis.values.get(KEY)).toBe(300);
  });

  it('una tabla de PDF sin encabezado va por enlace; ordenada en el Importador, se confirma en el chat', async () => {
    const w = world();
    const { run, tableId } = await w.ready(customers(30), { layout: 'raw' });
    Object.assign(w.db.rows('import_sources', { run_id: run.id })[0], { format_class: 'pdf' });
    expect((await refused(confirm(w, run))).message).toBe('La tabla del PDF salió desordenada: ordénala en el Importador');
    const row = w.db.rows('import_staging_rows', { table_id: tableId })[0];
    Object.assign(w.db.rows('import_tables', { id: tableId })[0], { layout_ops: [{ op: 'header_row', row_ref: row.row_ref }] });
    expect(await evaluate(w, run)).toMatchObject({ handoff: null });
    expect(await confirm(w, run)).toMatchObject({ status: 'queued' });
  });

  it('una columna obligatoria que se responde en el chat no manda al Importador', async () => {
    const w = world();
    const { run, tableId } = await w.ready(customers(3), { column_map: fields('document_number') });
    await asUser(ANA, () =>
      w.decisions.ensure(run as any, { kind: 'column', table_id: tableId, impact: 'low', options: [{ value: 'first_name', label: 'Nombre' }] } as any),
    );
    expect((await evaluate(w, run)).handoff).toBeNull();
  });

  it('300 clientes y luego 300 productos en la misma conversación: la segunda por enlace; en otra conversación, no', async () => {
    const w = world();
    const { run: first } = await w.ready(customers(300));
    const { run: second } = await w.ready(products(300), { ...STOCK, column_map: fields('name', 'sku') });
    await confirm(w, first);
    const answer = await refused(confirm(w, second, { agent_key: 'vexi', conversation_id: 77 }));
    expect(answer.message).toBe('Son 300 filas y en esta conversación ya van 300: más de las 500 que puedo confirmar aquí');
    expect(answer.details.handoff.url).toContain('from=vexi&conversation=77');
    expect(await confirm(w, second, { agent_key: 'vex', conversation_id: 78 })).toMatchObject({ status: 'queued' });
  });

  it('dos confirmaciones de 300 en paralelo: una pasa y la otra 409', async () => {
    const w = world();
    const { run: a } = await w.ready(customers(300));
    const { run: b } = await w.ready(products(300), { ...STOCK, column_map: fields('name', 'sku') });
    const results = await Promise.allSettled([confirm(w, a), confirm(w, b)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!.reason as VendixHttpException;
    expect(lost.errorCode).toBe('IMPORT_VEX_HANDOFF_REQUIRED');
    expect(w.redis.values.get(KEY)).toBe(300);
    expect(w.launcher.launch).toHaveBeenCalledTimes(1);
  });

  it('la reserva queda en la importación; si termina fallida se devuelve, y si aplica 280 quedan 280', async () => {
    const w = world();
    const { run } = await w.ready(customers(300));
    await confirm(w, run);
    const reservation = parseImportVexRowReservation(w.db.rows('import_runs', { id: run.id })[0].vex_row_reservation);
    expect(reservation).toMatchObject({ key: KEY, reserved: 300 });
    const end = (status: any, applied_rows: number) =>
      w.counter.onRunFinished({ run_id: run.id as number, store_id: 1, status, applied_rows, vex_row_reservation: reservation });
    await end('completed', 280);
    expect(w.redis.values.get(KEY)).toBe(280);
    w.redis.values.set(KEY, 300);
    await end('failed', 0);
    expect(await w.counter.used(1, 77)).toBe(0);
  });

  it('si la carga no se puede encolar, la reserva se devuelve y se puede intentar de nuevo', async () => {
    const w = world();
    const { run } = await w.ready(customers(300));
    w.launcher.launch.mockImplementationOnce(async () => {
      Object.assign(w.db.rows('import_runs', { id: run.id })[0], { status: 'ready' });
      throw new HttpError(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED);
    });
    expect((await failure(confirm(w, run))).errorCode).toBe('IMPORT_RUN_ENQUEUE_FAILED');
    expect(w.redis.values.size).toBe(0);
    expect(parseImportVexRowReservation(w.db.rows('import_runs', { id: run.id })[0].vex_row_reservation)).toBeNull();
    await confirm(w, run);
    expect(w.redis.values.get(KEY)).toBe(300);
  });

  it('si otra persona la movió antes, no queda nada reservado', async () => {
    const w = world();
    const { run } = await w.ready(customers(10));
    const archive = jest.spyOn(w.counter, 'reserve');
    archive.mockImplementationOnce(async (store, conversation, rows) => {
      const held = await Object.getPrototypeOf(w.counter).reserve.call(w.counter, store, conversation, rows);
      Object.assign(w.db.rows('import_runs', { id: run.id })[0], { status: 'cancelled' });
      return held;
    });
    expect((await failure(confirm(w, run))).errorCode).toBe('IMPORT_RUN_STATE_CONFLICT');
    expect(w.redis.values.size).toBe(0);
  });

  it('sin conversación cada llamada se mide sola; con Redis caído no se carga nada', async () => {
    const w = world();
    const alone = { agent_key: 'agent', conversation_id: null };
    const { run: a } = await w.ready(customers(300));
    const { run: b } = await w.ready(products(300), { ...STOCK, column_map: fields('name', 'sku') });
    await confirm(w, a, alone);
    await confirm(w, b, alone);
    expect(w.redis.values.size).toBe(0);
    expect(w.db.rows('import_runs', { id: a.id })[0].vex_row_reservation).toBeUndefined();
    const { run: c } = await w.ready(customers(5));
    w.redis.down = true;
    expect((await failure(confirm(w, c))).errorCode).toBe('IMPORT_INFRA_UNAVAILABLE');
    expect(w.db.rows('import_runs', { id: c.id })[0].status).toBe('ready');
  });

  it('un asistente nunca acepta la revisión de lo leído con IA', async () => {
    const w = world();
    const { run } = await w.ready(customers(3), { table_key: 'ai-1' });
    expect((await refused(confirm(w, run, VEX, { ai_review_ack: true }))).details.reason).toBe('ai_review');
    const { run: plain } = await w.ready(customers(3));
    await refused(confirm(w, plain, VEX, { ai_review_ack: true }));
    expect(w.launcher.launch).not.toHaveBeenCalled();
  });

  describe('POST …/confirm y PATCH …/decisions', () => {
    const controller = (w: World) =>
      new ImportsController(
        w.runs as any, new ResponseService(), w.access, w.view, w.staging, w.lifecycle, {} as any, {} as any, undefined, w.eligibility,
      );

    it('con encabezado, 501 filas → 409; sin él, la pantalla carga igual que hoy y no toca el contador', async () => {
      const w = world();
      const { run } = await w.ready(customers(501));
      const c = controller(w);
      await refused(asUser(ANA, () => c.confirm(run.public_id, { revision: run.revision }, VEX)));
      await asUser(ANA, () => c.confirm(run.public_id, { revision: run.revision }));
      expect(w.db.rows('import_runs', { id: run.id })[0].status).toBe('queued');
      expect(w.redis.values.size).toBe(0);
    });

    it('una decisión de inventario, pedida por un asistente → 409; una del chat, pasa', async () => {
      const w = world();
      const { run, tableId } = await w.ready(customers(3));
      const card = (kind: string, impact: string, value: string) =>
        asUser(ANA, () => w.decisions.ensure(run as any, { kind, table_id: tableId, impact, options: [{ value, label: value }] } as any));
      const stock = await card('column_movement', 'high', 'initial_stock');
      const target = await card('target', 'low', 'customers');
      const c = controller(w);
      const answer = (id: bigint, value: string) =>
        asUser(ANA, () => c.decide(run.public_id, String(id), { revision: run.revision, value }, VEX));
      expect((await refused(answer(stock.id, 'initial_stock'))).details.reason).toBe('stock');
      await answer(target.id, 'customers');
      expect(w.db.rows('import_decisions', { id: target.id })[0].status).toBe('resolved');
      expect(w.db.rows('import_decisions', { id: stock.id })[0].status).not.toBe('resolved');
    });
  });
});
