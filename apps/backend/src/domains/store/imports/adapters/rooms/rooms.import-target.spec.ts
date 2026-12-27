import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { UnitsService } from '../../../hospitality/units/units.service';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  type ImportRunItem,
  type ImportStagingRow,
} from '../../contracts/imports-contract';
import type { ApplyCtx, RevertCtx } from '../../contracts/import-target-handler.types';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { RoomsImportTargetsRegistrar } from './rooms-import-targets.registrar';
import { ROOMS_TRACKED_COLUMNS, RoomsImportTarget } from './rooms.import-target';

/**
 * u3-18 · habitaciones como destino del importador
 * (odd/tasks/importador-universal.md §5.3.3 «Habitaciones (`rooms`)», §9.3,
 * §9.4; R7, D2, D10, D11 · S2, S7, S12, S19).
 *
 * Como administrador de un hotel en Vendix, quiero cargar en el Importador la
 * lista de mis habitaciones con su tipo (Excel, CSV, PDF o una foto) para
 * tenerlas creadas sin digitarlas, y poder deshacer la carga mientras nadie
 * las haya reservado.
 *
 * Pasos en pantalla (cuando exista la UI de O5): Importar → subir la lista
 * (si es una foto, «Leer con IA») → Revisar (12 filas «Crear») → Cargar →
 * Hotelería › Habitaciones muestra las 12. Historial → «Deshacer» → quedan
 * inactivas; la que tiene una reserva sigue activa y dice por qué.
 */

const HOUR = 3_600_000;
const STORE = 11;
const ORG = 5;

const staging = (id: number, data: Record<string, unknown>, extra: Partial<ImportStagingRow> = {}): ImportStagingRow => ({
  id,
  table_id: '1',
  row_ref: `1:s1:${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  issues: [],
  ...extra,
});

const asStore = <T>(fn: () => Promise<T>, store = STORE, organization = ORG) =>
  RequestContextService.runIsolated({ store_id: store, organization_id: organization, user_id: 2 } as never, fn);

const TYPES = [
  { id: 1, name: 'Doble', code: 'DBL', is_active: true },
  { id: 2, name: 'Suite Ejecutiva', code: null, is_active: true },
  { id: 3, name: 'Cabaña', code: null, is_active: false },
];

/** Client double: the store, its room types and the codes it already has. */
const client = (opts: { industries?: string[]; units?: { id: number; code: string; is_active: boolean }[] } = {}) => ({
  stores: { findFirst: jest.fn(async () => ({ industries: opts.industries ?? ['hospitality'] })) },
  lodging_unit_types: { findMany: jest.fn(async () => TYPES) },
  $queryRaw: jest.fn(async () => opts.units ?? []),
});

const build = (opts: Parameters<typeof client>[0] = {}) => {
  const db = client(opts);
  let id = 100;
  const units = {
    createBulk: jest.fn(async (dto: { codes: string[] }) =>
      // Like the writer: by code, not in the order asked.
      [...dto.codes].sort().map((code) => ({ id: ++id, code })),
    ),
    update: jest.fn(async () => ({})),
  };
  const target = new RoomsImportTarget({ withoutScope: () => db } as never, units as never);
  const ctx = {
    tx: db,
    run_public_id: 'run',
    snapshot: { run_id: 7, store_id: STORE, organization_id: ORG },
  } as unknown as ApplyCtx;
  return { db, units, target, ctx };
};

describe('RoomsImportTarget · contrato', () => {
  it('§5.5: `store:lodging:inventory:write` carga y deshace; best_effort, por página, impacto bajo', () => {
    const { target } = build();
    expect(target.requiredPermission).toBe(IMPORT_TARGET_PERMISSIONS.rooms.load);
    expect(target.requiredPermission).toEqual({ create: ['store:lodging:inventory:write'] });
    expect(target.revertPermission).toEqual(['store:lodging:inventory:write']);
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect([target.undo, target.atomicity, target.impact()]).toEqual(['best_effort', 'page', 'low']);
    expect(target.movements).toEqual(['create']);
    expect(target.matchKeys).toEqual([['code']]);
  });

  it('el registrar lo deja en el registro', () => {
    const registry = new ImportTargetRegistry();
    new RoomsImportTargetsRegistrar(registry, {} as never, {} as never).onModuleInit();
    expect(registry.get('rooms')).toBeInstanceOf(RoomsImportTarget);
  });
});

describe('RoomsImportTarget · reglas de la fila', () => {
  const check = async (data: Record<string, unknown>, opts: Parameters<typeof client>[0] = {}) =>
    (await asStore(() => build(opts).target.validateRows([staging(1, data)], { table_id: '1', movement: 'create' })))[0];
  const codes = (v: Awaited<ReturnType<typeof check>>) => v.issues.map((i) => `${i.field}:${i.code}`);

  it('número y tipo que existe → se crea; el tipo se reconoce por nombre o código, sin tildes ni mayúsculas', async () => {
    for (const unit_type of ['Doble', ' doble ', 'dbl', 'SUITE  EJECUTIVA']) {
      expect(await check({ code: '101', unit_type })).toMatchObject({ status: 'valid', action: 'create', issues: [] });
    }
    // A sheet gives numbers.
    expect(await check({ code: 101, unit_type: 'Doble', floor: 1 })).toMatchObject({ status: 'valid' });
  });

  it('sin número, sin tipo, tipo desconocido o inactivo, y textos más largos que la columna → error con su motivo', async () => {
    expect(codes(await check({ unit_type: 'Doble' }))).toEqual(['code:required']);
    expect(codes(await check({ code: '101' }))).toEqual(['unit_type:required']);
    const unknown = await check({ code: '101', unit_type: 'Triple' });
    expect(codes(unknown)).toEqual(['unit_type:unit_type_not_found']);
    expect(unknown.issues[0].message).toContain('Triple');
    expect(codes(await check({ code: '101', unit_type: 'Cabaña' }))).toEqual(['unit_type:unit_type_inactive']);
    expect(codes(await check({ code: 'x'.repeat(31), unit_type: 'Doble', floor: 'y'.repeat(31), zone: 'z'.repeat(61) }))).toEqual([
      'code:too_long',
      'floor:too_long',
      'zone:too_long',
    ]);
  });

  it('una habitación que la tienda ya tiene no se crea otra vez; si está inactiva lo dice', async () => {
    const active = await check({ code: 'A-1', unit_type: 'Doble' }, { units: [{ id: 9, code: 'a-1', is_active: true }] });
    expect(active).toMatchObject({ action: 'error', status: 'error' });
    expect(codes(active)).toEqual(['code:exists_in_store']);
    const inactive = await check({ code: '101', unit_type: 'Doble' }, { units: [{ id: 9, code: '101', is_active: false }] });
    expect(inactive.issues[0].message).toContain('inactiva');
  });

  it('las notas no se pierden en silencio: la fila carga y avisa que Vendix no las guarda en la habitación', async () => {
    const v = await check({ code: '101', unit_type: 'Doble', notes: 'Vista al mar' });
    expect(v).toMatchObject({ status: 'warning', action: 'create' });
    expect(codes(v)).toEqual(['notes:notes_not_saved']);
  });

  it('una tienda sin Hotelería no carga habitaciones (la misma regla de la pantalla)', async () => {
    const v = await check({ code: '101', unit_type: 'Doble' }, { industries: ['retail'] });
    expect(codes(v)).toEqual(['code:lodging_industry']);
  });

  it('filas excluidas no responden, omitidas siguen omitidas, y sin tienda en el contexto falla cerrado', async () => {
    const { target } = build();
    const scope = { table_id: '1' };
    const out = await asStore(() =>
      target.validateRows([staging(1, {}, { status: 'excluded' }), staging(2, {}, { action: 'skip' })], scope),
    );
    expect(out).toEqual([{ row_id: 2, status: 'valid', action: 'skip', existing_id: null, issues: [] }]);
    await expect(target.validateRows([staging(1, {})], scope)).rejects.toThrow(/store/);
  });
});

describe('RoomsImportTarget · carga por tipo', () => {
  const row = (id: number, code: string, unit_type: string, extra = {}) => staging(id, { code, unit_type, ...extra });

  it('12 habitaciones de 2 tipos → una llamada a createBulk por tipo y cada fila con SU habitación', async () => {
    const { target, units, ctx } = build();
    const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, String(112 - i), i % 2 ? 'Doble' : 'Suite Ejecutiva'));
    const results = await asStore(() => target.applyPage(rows, ctx));
    expect(units.createBulk).toHaveBeenCalledTimes(2);
    expect(units.createBulk.mock.calls.map(([dto]) => dto)).toEqual([
      { codes: ['112', '110', '108', '106', '104', '102'], unit_type_id: 2 },
      { codes: ['111', '109', '107', '105', '103', '101'], unit_type_id: 1 },
    ]);
    expect(results.map((r) => r.status)).toEqual(Array(12).fill('created'));
    expect(results.map((r) => r.row_id)).toEqual(rows.map((r) => BigInt(r.id)));
    // The writer answers sorted by code: row 1 is «112», the last of its call.
    expect(results[0].entity_id).toBe(106);
    expect(new Set(results.map((r) => r.entity_id)).size).toBe(12);
  });

  it('el piso y la zona son comunes a la llamada: se agrupan también por ellos', async () => {
    const { target, units, ctx } = build();
    await asStore(() =>
      target.applyPage([row(1, '101', 'Doble', { floor: '1' }), row(2, '201', 'Doble', { floor: '2', zone: 'Torre B' }), row(3, '102', 'Doble', { floor: 1 })], ctx),
    );
    expect(units.createBulk.mock.calls.map(([dto]) => dto)).toEqual([
      { codes: ['101', '102'], unit_type_id: 1, floor: '1' },
      { codes: ['201'], unit_type_id: 1, floor: '2', zone: 'Torre B' },
    ]);
  });

  it('más de 100 de un tipo → trozos de 100', async () => {
    const { target, units, ctx } = build();
    await asStore(() => target.applyPage(Array.from({ length: 230 }, (_, i) => row(i + 1, `H${i}`, 'Doble')), ctx));
    expect(units.createBulk.mock.calls.map(([dto]) => dto.codes.length)).toEqual([100, 100, 30]);
  });

  it('si el escritor rechaza el grupo, solo la fila culpable queda en error', async () => {
    const { target, units, ctx } = build();
    let id = 500;
    units.createBulk.mockImplementation(async (dto: { codes: string[] }) => {
      if (dto.codes.includes('102')) throw new VendixHttpException(ErrorCodes.LODGING_UNIT_DUP_001);
      return dto.codes.map((code) => ({ id: ++id, code }));
    });
    const results = await asStore(() => target.applyPage([row(1, '101', 'Doble'), row(2, '102', 'Doble'), row(3, '103', 'Doble')], ctx));
    expect(results.map((r) => r.status)).toEqual(['created', 'error', 'created']);
    expect(results[1].error).toEqual({ code: 'writer_rejected', field: 'code', message: 'Ya existe una habitación con ese número' });
  });

  it('se vuelve a revisar al cargar: repetida en la página, ya creada por otra persona, con error u omitida no llega al escritor', async () => {
    const { target, units, ctx } = build({ units: [{ id: 9, code: '105', is_active: true }] });
    const results = await asStore(() =>
      target.applyPage(
        [
          row(1, 'A1', 'Doble'),
          row(2, 'a1 ', 'Doble'),
          row(3, '105', 'Doble'),
          staging(4, { code: '106', unit_type: 'Doble' }, { action: 'skip' }),
          staging(5, { code: '107' }, { action: 'error', status: 'error', issues: [{ field: 'unit_type', code: 'required', message: 'Falta', severity: 'error' }] }),
        ],
        ctx,
      ),
    );
    expect(units.createBulk).toHaveBeenCalledTimes(1);
    expect(units.createBulk.mock.calls[0][0].codes).toEqual(['A1']);
    expect(results.map((r) => [r.status, r.error?.code])).toEqual([
      ['created', undefined],
      ['error', 'duplicate_in_file'],
      ['error', 'exists_in_store'],
      ['skipped', undefined],
      ['error', 'required'],
    ]);
  });

  it('una caída sin nada escrito sube al runner; con habitaciones ya creadas las registra y deja el resto en error', async () => {
    const down = new Error('connection terminated');
    const first = build();
    first.units.createBulk.mockRejectedValue(down);
    await expect(asStore(() => first.target.applyPage([row(1, '101', 'Doble')], first.ctx))).rejects.toThrow(down);

    const later = build();
    later.units.createBulk.mockResolvedValueOnce([{ id: 1, code: '101' }] as never).mockRejectedValue(down);
    const results = await asStore(() => later.target.applyPage([row(1, '101', 'Doble'), row(2, '201', 'Suite Ejecutiva')], later.ctx));
    expect(results.map((r) => [r.status, r.error?.code])).toEqual([
      ['created', undefined],
      ['error', 'writer_unavailable'],
    ]);
  });

  it('un contexto de otra tienda no escribe nada', async () => {
    const { target, units, ctx } = build();
    await expect(asStore(() => target.applyPage([row(1, '101', 'Doble')], ctx), 99)).rejects.toThrow(/run store/);
    expect(units.createBulk).not.toHaveBeenCalled();
  });
});

// ─── Postgres (two stores) ───────────────────────────────────────────────────

describeTwoStores('RoomsImportTarget · Postgres (dos tiendas, UnitsService real)', () => {
  afterAll(() => closeTwoStoreHarness());

  /** The models `UnitsService` uses, scoped by the store of the request as the app does. */
  const scoped = (h: TwoStoreHarness) => {
    const store = () => RequestContextService.getContext()!.store_id as number;
    const model = (name: string) => {
      const delegate = (h.tx as unknown as Record<string, Record<string, (args: object) => unknown>>)[name];
      return new Proxy(delegate, {
        get: (target, method: string) => (args: { where?: object } = {}) =>
          target[method](method === 'createMany' ? args : { ...args, where: { ...args.where, store_id: store() } }),
      });
    };
    return new Proxy({}, { get: (_t, name: string) => (name === 'then' ? undefined : name === 'stores' ? h.tx.stores : model(name)) }) as never;
  };

  interface World {
    h: TwoStoreHarness;
    run: HarnessRun;
    target: RoomsImportTarget;
    ctx: ApplyCtx;
    as<T>(fn: () => Promise<T>, store?: HarnessStore): Promise<T>;
  }

  const roomType = async (h: TwoStoreHarness, store: HarnessStore, name: string) => {
    const product_id = (await h.insert('products', {
      store_id: store.store_id,
      name: `Noche – ${name}`,
      slug: `noche-${name}-${store.store_id}`.toLowerCase(),
      base_price: 1,
      state: 'active',
    })) as number;
    return (await h.insert('lodging_unit_types', { store_id: store.store_id, product_id, name, max_adults: 2, max_occupancy: 2 })) as number;
  };

  const world = async (h: TwoStoreHarness): Promise<World> => {
    for (const store of [h.a, h.b]) {
      await h.tx.$executeRaw(Prisma.sql`UPDATE stores SET industries = '{hospitality}' WHERE id = ${store.store_id}`);
    }
    await roomType(h, h.a, 'Doble');
    await roomType(h, h.a, 'Suite');
    // Store B: another type and the same number, which A must neither see nor touch.
    const triple = await roomType(h, h.b, 'Triple');
    await h.insert('lodging_units', { store_id: h.b.store_id, unit_type_id: triple, code: '101' });
    const run = await h.createRun(h.a);
    return {
      h,
      run,
      target: new RoomsImportTarget({ withoutScope: () => h.tx } as never, new UnitsService(scoped(h))),
      ctx: {
        tx: h.tx,
        run_public_id: run.public_id,
        snapshot: { run_id: run.id, public_id: run.public_id, store_id: h.a.store_id, organization_id: h.a.organization_id },
      } as ApplyCtx,
      as: (fn, store = h.a) => asStore(fn, store.store_id, store.organization_id),
    };
  };

  const TWELVE = Array.from({ length: 12 }, (_, i) => ({ code: String(101 + i), unit_type: i < 8 ? 'Doble' : 'Suite', floor: '1' }));

  /** The runner's sequence for one page: validate → apply → after → items. */
  const load = async (w: World, data: Record<string, unknown>[] = TWELVE) => {
    const rows = data.map((d, i) => staging(i + 1, d));
    const validations = await w.as(() => w.target.validateRows(rows, { table_id: 't', movement: 'create' }));
    const checked = rows.map((r, i) => ({ ...r, action: validations[i].action, status: validations[i].status, issues: validations[i].issues }));
    const results = await w.as(() => w.target.applyPage(checked as ImportStagingRow[], w.ctx));
    const ids = results.flatMap((r) => (r.entity_id ? [r.entity_id] : []));
    const after = await w.target.captureAfter(ids, [], w.ctx);
    const items: ImportRunItem[] = [];
    for (const id of ids) items.push(await item(w, id, after[id]));
    return { validations, results, ids, after, items };
  };

  let seq = 0;
  const item = async (w: World, entity_id: number, after: object = {}, extra: Partial<ImportRunItem> = {}): Promise<ImportRunItem> => {
    const applied_at = new Date(Date.now() - HOUR);
    const base = {
      run_id: w.run.id,
      store_id: w.run.store_id,
      row_ref: `1:s1:${++seq}`,
      entity: 'rooms',
      entity_id,
      action: 'created' as const,
      movement: 'create' as const,
      undo_mode: 'best_effort' as const,
      after: after as Record<string, unknown>,
      after_hash: 'x'.repeat(64),
    };
    const id = (await w.h.insert('import_run_items', { ...base, organization_id: w.run.organization_id, table_id: w.run.table_id, applied_at })) as number;
    return {
      ...base,
      id,
      table_id: String(w.run.table_id),
      group_key: null,
      normalized_row: null,
      before: null,
      receipt: null,
      applied_at: applied_at.toISOString(),
      revert_status: 'pending',
      revert_reason: null,
      revert_message: null,
      revert_ref: null,
      revert_id: null,
      reverted_at: null,
      ...extra,
    } as ImportRunItem;
  };

  const revertCtx = async (w: World): Promise<RevertCtx> => ({ tx: w.h.tx, revert_public_id: await w.h.createRevert(w.run), now: new Date() });

  const unitsOf = (h: TwoStoreHarness, store: HarnessStore) =>
    h.tx.lodging_units.findMany({ where: { store_id: store.store_id }, orderBy: { code: 'asc' }, include: { unit_type: { select: { name: true } } } });

  /** A booked night of the room, `days` from today. */
  const book = async (w: World, unit_id: number, days: number) => {
    const unit = await w.h.tx.lodging_units.findFirstOrThrow({ where: { id: unit_id, store_id: w.h.a.store_id } });
    const reservation_id = await w.h.insert('lodging_reservations', { store_id: w.h.a.store_id, customer_id: w.h.a.user_id });
    const room = await w.h.insert('lodging_reservation_rooms', { store_id: w.h.a.store_id, reservation_id, unit_type_id: unit.unit_type_id, unit_id });
    await w.h.insert('lodging_room_nights', {
      store_id: w.h.a.store_id,
      reservation_room_id: room,
      unit_type_id: unit.unit_type_id,
      unit_id,
      night_date: new Date(Date.now() + days * 24 * HOUR),
      is_active: true,
    });
    return room;
  };

  it('aceptación: 12 habitaciones de 2 tipos se crean en su tienda y el deshacer las desactiva', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { results, ids, after, items } = await load(w);
      expect(results.map((r) => r.status)).toEqual(Array(12).fill('created'));
      const rooms = await unitsOf(h, h.a);
      expect(rooms.map((r) => [r.code, r.unit_type.name, r.floor, r.is_active])).toEqual(
        TWELVE.map((r) => [r.code, r.unit_type, r.floor, true]),
      );
      // Every row points at its own room.
      expect(ids).toEqual(rooms.map((r) => r.id));
      expect(Object.keys(after[ids[0]])).toEqual([...ROOMS_TRACKED_COLUMNS]);

      const outcomes = await w.as(async () => w.target.revert(items, [], await revertCtx(w)));
      expect(outcomes.map((o) => o.status)).toEqual(Array(12).fill('reverted'));
      expect((await unitsOf(h, h.a)).map((r) => r.is_active)).toEqual(Array(12).fill(false));
      // Store B keeps its own «101».
      expect((await unitsOf(h, h.b)).map((r) => [r.code, r.is_active])).toEqual([['101', true]]);

      // The same undo again finds them inactive: nothing to do, nothing fails.
      const again = await w.as(async () => w.target.revert(items, [], await revertCtx(w)));
      expect(again.every((o) => o.status === 'reverted' && o.reason === 'already_reverted')).toBe(true);
    }));

  it('aceptación: la que tiene una reserva queda bloqueada (used_downstream) y activa; las otras 11 se desactivan', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { ids, items } = await load(w);
      const room = await book(w, ids[3], 5);
      const outcomes = await w.as(async () => w.target.revert(items, [], await revertCtx(w)));
      expect(outcomes[3]).toEqual({
        item_id: items[3].id,
        status: 'blocked',
        reason: 'used_downstream',
        message_key: 'imports.revert.blocked.used_downstream',
        ref: { ref_table: 'lodging_reservation_rooms', ref_id: room },
      });
      expect(outcomes.filter((o) => o.status === 'reverted')).toHaveLength(11);
      const active = (await unitsOf(h, h.a)).filter((r) => r.is_active);
      expect(active.map((r) => r.id)).toEqual([ids[3]]);
    }));

  it('el escritor también la protege: una noche futura que la sonda no alcanzó a ver → used_downstream, no «falló»', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { ids, items } = await load(w, TWELVE.slice(0, 1));
      const ctx = await revertCtx(w);
      const update = jest.spyOn(UnitsService.prototype, 'update').mockImplementationOnce(async () => {
        throw new VendixHttpException(ErrorCodes.LODGING_UNIT_IN_USE_001);
      });
      const [outcome] = await w.as(() => w.target.revert(items, [], ctx));
      update.mockRestore();
      expect(outcome).toMatchObject({ status: 'blocked', reason: 'used_downstream' });
      expect(ids).toHaveLength(1);
    }));

  it('dos tiendas: los tipos y los números de B no existen para A, y un contexto de B no deshace lo de A', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { validations, items } = await load(w, [{ code: '101', unit_type: 'Doble' }, { code: '900', unit_type: 'Triple' }]);
      expect(validations.map((v) => v.action)).toEqual(['create', 'error']);
      const [outcome] = await w.as(async () => w.target.revert(items, [], await revertCtx(w)), h.b);
      expect(outcome).toMatchObject({ status: 'failed' });
      expect((await unitsOf(h, h.a)).map((r) => r.is_active)).toEqual([true]);
      // An item that points at a room of B is not found, and B's room stays.
      const [room] = await unitsOf(h, h.b);
      const foreign = await item(w, room.id);
      const [gone] = await w.as(async () => w.target.revert([foreign], [], await revertCtx(w)));
      expect(gone).toMatchObject({ status: 'not_applicable', reason: 'not_found' });
      expect((await unitsOf(h, h.b))[0].is_active).toBe(true);
    }));

  it('el deshacer corre también sin contexto de petición (pone la tienda del run) y respeta la ventana', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { items } = await load(w, TWELVE.slice(0, 2));
      const ctx = await revertCtx(w);
      const [first] = await w.target.revert([items[0]], [], ctx);
      expect(first).toMatchObject({ status: 'reverted', message_key: 'imports.revert.rooms.deactivated' });
      const late = { ...ctx, now: new Date(Date.now() + 40 * 24 * HOUR) };
      const [second] = await w.target.revert([items[1]], [], late);
      expect(second).toMatchObject({ status: 'blocked', reason: 'window_expired' });
    }));
});
