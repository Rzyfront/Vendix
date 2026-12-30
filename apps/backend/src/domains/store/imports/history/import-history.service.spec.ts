/* eslint-disable @typescript-eslint/no-explicit-any */
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GUARDS_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { BULK_UPLOAD_TYPES } from '../../bulk-uploads/bulk-upload-log.types';
import { IMPORT_ENABLED_SCOPE } from '../contracts/import-decisions';
import { IMPORT_LEGACY_LOCK_TYPES } from '../contracts/imports-contract';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { asUser } from '../staging/testing/staging-memory.double';
import { QueryImportHistoryDto } from './dto/query-import-history.dto';
import { QueryImportOriginDto } from './dto/query-import-origin.dto';
import { ImportHistoryController } from './import-history.controller';
import {
  BULK_UPLOAD_TYPE_TARGETS,
  IMPORT_LOCK_TYPE_PERMISSIONS,
  ImportHistoryService,
} from './import-history.service';

/**
 * u5-05 (§2.6, §14.7).
 *
 * Como dueño o empleado de una tienda, quiero ver en un solo historial lo que
 * cargué con el importador, con plantilla y con Vex, para saber qué entró sin
 * ver nunca lo de otra tienda ni lo que mi rol no permite.
 */

type Row = Record<string, any>;

/** What Postgres does with the pattern Prisma sends: `%` and `_` are wildcards unless escaped. */
function like(value: unknown, pattern: string, flags = ''): boolean {
  if (typeof value !== 'string') return false;
  const source = pattern.replace(/\\([\s\S])|[\s\S]/g, (token, escaped?: string) => {
    if (escaped === undefined && token === '%') return '[\\s\\S]*';
    if (escaped === undefined && token === '_') return '[\\s\\S]';
    return (escaped ?? token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${source}$`, flags).test(value);
}

/** Prisma `where` subset used by the service, relations (`some`) included. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (key === 'AND') return (cond as Row[]).every((c) => matches(row, c));
    if (key === 'OR') return (cond as Row[]).some((c) => matches(row, c));
    const value = row[key];
    if (key === 'NOT') {
      // SQL: NOT (NULL LIKE …) is NULL, so the row is dropped.
      return Object.keys(cond).every((k) => row[k] !== null) && !matches(row, cond as Row);
    }
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) return value === cond;
    if ('some' in cond) return (value as Row[]).some((child) => matches(child, cond.some));
    if ('in' in cond && !cond.in.includes(value)) return false;
    if ('notIn' in cond && cond.notIn.includes(value)) return false;
    if ('not' in cond && (value === null || value === cond.not)) return false;
    if ('gte' in cond && !(value >= cond.gte)) return false;
    if ('gt' in cond && !(value !== null && value > cond.gt)) return false;
    if ('startsWith' in cond && !like(value, `${cond.startsWith}%`)) return false;
    if ('contains' in cond && !like(value, `%${cond.contains}%`, 'i')) return false;
    return true;
  });
}

const STORE_A = { store_id: 1, organization_id: 10 };
const STORE_B = { store_id: 2, organization_id: 10 };
const ANA = 7;
const LUIS = 8;
const NAMES: Record<number, Row> = {
  [ANA]: { first_name: 'Ana', last_name: 'Ruiz', username: 'ana' },
  [LUIS]: { first_name: 'Luis', last_name: null, username: 'luis' },
};
const PUBLIC = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function world() {
  const runs: Row[] = [];
  const logs: Row[] = [];
  const items: Row[] = [];
  const reads: { model: string; args: Row }[] = [];
  /** Like `StorePrismaService`: the store of the context is added to every read. */
  const delegate = (model: string, rows: Row[]) => {
    const scoped = (args: Row = {}) => {
      reads.push({ model, args });
      const store_id = RequestContextService.getContext()?.store_id;
      return rows.filter((r) => r.store_id === store_id && matches(r, args.where));
    };
    return {
      findMany: jest.fn(async (args: Row = {}) => {
        const found = [...scoped(args)];
        if (args.orderBy) found.sort((a, b) => b.created_at - a.created_at || b.id - a.id);
        return args.take === undefined ? found : found.slice(0, args.take);
      }),
      count: jest.fn(async (args: Row = {}) => scoped(args).length),
      aggregate: jest.fn(async (args: Row = {}) => {
        const found = scoped(args);
        return {
          _count: { _all: found.length },
          _sum: { successful_rows: found.length ? found.reduce((n, r) => n + r.successful_rows, 0) : null },
        };
      }),
    };
  };
  const prisma: Row = {
    import_runs: delegate('import_runs', runs),
    bulk_upload_logs: delegate('bulk_upload_logs', logs),
    import_run_items: {
      findFirst: jest.fn(async (args: Row) => {
        const found = (await delegate('import_run_items', items).findMany({ where: args.where })) as Row[];
        expect(args.orderBy).toEqual({ id: 'desc' });
        return found.sort((x, y) => y.id - x.id)[0] ?? null;
      }),
    },
    store_settings: { findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })) },
  };
  const pool = { getStatus: jest.fn(async () => ({ windows: [{ key: 'month', tokens_cap: 10_000, tokens_used: 0 }] })) };
  const service = new ImportHistoryService(prisma as any, new ImportRunAccessService(prisma as any), pool as any);

  const run = (over: Row = {}) => {
    const id = runs.length + 1;
    const user_id = over.user_id ?? ANA;
    const row = {
      id,
      ...STORE_A,
      public_id: PUBLIC(id),
      number: id,
      origin: 'ui',
      user_id,
      user: NAMES[user_id],
      status: 'completed',
      needs_input_reason: null,
      close_reason: null,
      completed_at: null,
      undo_until: null,
      counters: {},
      ai_usage: {},
      created_at: new Date('2026-12-04T15:00:00Z'),
      sources: [{ file_name: 'productos_siigo.xlsx', chat_attachment_kept: null }],
      tables: [{ target_key: 'products', status: 'applied', row_count: 412, movement: 'create', column_map: [] }],
      ...over,
    };
    runs.push(row);
    return row;
  };
  const log = (over: Row = {}) => {
    const id = logs.length + 1;
    const user_id = over.user_id === undefined ? LUIS : over.user_id;
    const row = {
      id,
      store_id: STORE_A.store_id,
      user_id,
      user: user_id === null ? null : NAMES[user_id],
      upload_type: 'customers',
      file_name: 'clientes.xlsx',
      session_id: null,
      total_rows: 230,
      successful_rows: 200,
      status: 'completed',
      created_at: new Date('2026-12-03T15:00:00Z'),
      ...over,
    };
    logs.push(row);
    return row;
  };
  /** What `source` did with one record. */
  const item = (source: Row, over: Row = {}) =>
    items.push({
      id: items.length + 1,
      store_id: source.store_id,
      run: source,
      entity: 'products',
      entity_id: 77,
      action: 'created',
      revert_status: 'pending',
      ...over,
    });
  const as = (permissions: string[], user_id = ANA, store = STORE_A) => ({
    origin: (entity: 'products' | 'customers', id: number) =>
      asUser({ ...store, user_id, permissions }, () => service.originOf(entity, id)),
    list: (query: Partial<QueryImportHistoryDto> = {}) =>
      asUser({ ...store, user_id, permissions }, () => service.list(query as QueryImportHistoryDto)),
    active: () => asUser({ ...store, user_id, permissions }, () => service.active()),
  });
  return { service, run, log, item, as, reads, prisma, pool };
}

const USE = 'store:imports:use';
const READ = 'store:imports:read';
const LEGACY = 'store:bulk_uploads:read';
const ALL = [USE, READ, LEGACY];

const forbidden = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(VendixHttpException);
  expect((error as VendixHttpException).getStatus()).toBe(403);
};

describe('ImportHistoryService (u5-05)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.setSystemTime(new Date('2026-12-10T12:00:00Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('une las 3 vías, de la más nueva a la más vieja; «bi_…» es Vex y solo el importador lleva número', async () => {
    const w = world();
    w.run({ number: 124 });
    w.log({ session_id: 'a1b2' });
    w.log({ session_id: 'bi_99', upload_type: 'journal_entries', created_at: new Date('2026-12-05T15:00:00Z') });
    w.log({ session_id: null, created_at: new Date('2026-12-01T15:00:00Z') });

    const page = await w.as(ALL).list();

    expect(page.total).toBe(4);
    expect(page.data.map((r) => [r.via, r.number, r.modules[0]])).toEqual([
      ['vex', null, { target: 'journal_entries', count: 230 }],
      ['importer', 124, { target: 'products', count: 412 }],
      ['template', null, { target: 'customers', count: 230 }],
      ['template', null, { target: 'customers', count: 230 }],
    ]);
    expect(page.data[1]).toMatchObject({
      public_id: PUBLIC(1),
      log_id: null,
      user_name: 'Ana Ruiz',
      is_me: true,
      files: [{ name: 'productos_siigo.xlsx', chat_attachment: null }],
      can_open: true,
    });
    expect(page.data[2]).toMatchObject({ public_id: null, log_id: 1, user_name: 'Luis' });
  });

  it('dos tiendas: cada una ve solo lo suyo, en la lista, los totales y las estadísticas', async () => {
    const w = world();
    w.run({ counters: { created: 5 } });
    w.log({});
    w.run({ ...STORE_B, counters: { created: 1000 }, sources: [{ file_name: 'ajeno.xlsx', chat_attachment_kept: null }] });
    w.log({ store_id: STORE_B.store_id, file_name: 'ajeno.csv', successful_rows: 3 });

    const a = await w.as(ALL).list();
    const b = await w.as(ALL, ANA, STORE_B).list();

    expect(a.data.flatMap((r) => r.files.map((f) => f.name))).toEqual(['productos_siigo.xlsx', 'clientes.xlsx']);
    expect(b.data.flatMap((r) => r.files.map((f) => f.name))).toEqual(['ajeno.xlsx', 'ajeno.csv']);
    expect([a.total, a.stats.imports, a.stats.records]).toEqual([2, 2, 205]);
    expect([b.total, b.stats.imports, b.stats.records]).toEqual([2, 2, 1003]);
  });

  it('no sale ningún id numérico del run, la tienda ni la persona', async () => {
    const w = world();
    w.run({ id: 98765, user_id: LUIS });
    const [row] = (await w.as(ALL).list()).data;
    expect(Object.keys(row)).not.toEqual(expect.arrayContaining(['id']));
    expect(JSON.stringify(row)).not.toMatch(/98765|store_id|user_id|organization_id/);
  });

  describe('quién ve qué', () => {
    const seeded = () => {
      const w = world();
      w.run({ user_id: ANA });
      w.run({ user_id: LUIS });
      w.log({});
      w.log({ session_id: 'bi_1' });
      return w;
    };

    it('con :use sin :read ve solo lo suyo y ninguna carga vieja', async () => {
      const page = await seeded().as([USE]).list();
      expect(page.data.map((r) => [r.via, r.is_me])).toEqual([['importer', true]]);
      expect([page.total, page.stats.imports]).toEqual([1, 1]);
    });

    it('con :read ve también lo de los demás y las cargas viejas, sin poder abrir su detalle', async () => {
      const page = await seeded().as([READ]).list();
      expect(page.total).toBe(4);
      expect(page.data.filter((r) => r.via === 'importer').every((r) => r.can_open)).toBe(true);
      expect(page.data.filter((r) => r.via !== 'importer').map((r) => r.can_open)).toEqual([false, false]);
    });

    it('con solo store:bulk_uploads:read ve «Carga con plantilla» y «Vex», y las abre', async () => {
      const w = seeded();
      const page = await w.as([LEGACY]).list();
      expect(page.data.map((r) => r.via).sort()).toEqual(['template', 'vex']);
      expect(page.data.every((r) => r.can_open)).toBe(true);
      expect(w.reads.some((r) => r.model === 'import_runs')).toBe(false);
    });

    it('sin ninguno de los tres, 403 sin leer nada', async () => {
      const w = seeded();
      await forbidden(w.as(['store:products:create']).list());
      expect(w.reads).toEqual([]);
    });
  });

  it('«Descartar» solo en borradores propios sin nada cargado; nunca «Deshacer»', async () => {
    const w = world();
    const statuses = ['uploaded', 'analyzing', 'needs_input', 'ready', 'queued', 'applying', 'completed', 'partial', 'failed', 'cancelled'];
    for (const status of statuses) w.run({ status });
    w.run({ status: 'needs_input', needs_input_reason: 'approval', completed_at: new Date() });
    w.run({ status: 'ready', user_id: LUIS });

    const { data } = await w.as(ALL).list();

    expect(data.filter((r) => r.available_actions.length > 0).map((r) => r.status).sort()).toEqual(
      ['analyzing', 'needs_input', 'ready', 'uploaded'],
    );
    expect(new Set(data.flatMap((r) => r.available_actions))).toEqual(new Set(['discard']));
    // Without :use the cancel endpoint answers 403: it is not offered.
    expect((await w.as([READ]).list()).data.flatMap((r) => r.available_actions)).toEqual([]);
  });

  describe('«Deshacer» con la entrega encendida', () => {
    const REVERT = 'store:imports:revert';
    const open = { undo_until: new Date('2026-12-11T00:00:00Z'), counters: { created: 398 } };
    const undoable = (data: { number: number | null; available_actions: string[] }[]) =>
      data.filter((r) => r.available_actions.includes('revert')).map((r) => r.number).sort();

    it('sale en lo cargado dentro de los 7 días, también si quedó a medias; nunca vencido, deshecho o sin nada cargado', async () => {
      const w = world();
      w.run({ status: 'completed', ...open }); // 1
      w.run({ status: 'partial', ...open, counters: {} }); // 2: interrupted, its count may be behind
      w.run({ status: 'partially_reverted', ...open }); // 3
      w.run({ status: 'completed', ...open, undo_until: new Date('2026-12-10T12:00:00Z') });
      w.run({ status: 'completed', ...open, counters: { created: 0, updated: 0 } });
      for (const status of ['reverted', 'reverting', 'failed', 'ready', 'applying']) w.run({ status, ...open });
      const page = await w.as([...ALL, REVERT]).list();
      expect(undoable(page.data)).toEqual([1, 2, 3]);
      // «Se pueden deshacer» counts exactly the rows that show the action.
      expect(page.stats.undoable).toBe(3);
    });

    it('sin el permiso no sale; lo de otra persona pide además poder ver lo de todos', async () => {
      const w = world();
      w.run({ status: 'completed', ...open });
      w.run({ status: 'completed', ...open, user_id: LUIS });
      expect(undoable((await w.as(ALL).list()).data)).toEqual([]);
      expect((await w.as(ALL).list()).stats.undoable).toBeNull();
      expect((await w.as([READ, REVERT]).list()).stats.undoable).toBe(2);
      expect(undoable((await w.as([USE, REVERT]).list()).data)).toEqual([1]);
      expect(undoable((await w.as([READ, REVERT]).list()).data)).toEqual([1, 2]);
    });

    it('apagada en esta entrega, nunca sale', async () => {
      const scope = jest.replaceProperty(IMPORT_ENABLED_SCOPE, 'undo', false);
      try {
        const w = world();
        w.run({ status: 'completed', ...open });
        expect(undoable((await w.as([...ALL, REVERT]).list()).data)).toEqual([]);
      } finally {
        scope.restore();
      }
    });
  });

  it('los módulos suman sus tablas y no cuentan las hojas que no se cargan', async () => {
    const w = world();
    const table = (target_key: string | null, row_count: number, status = 'applied') => ({ target_key, row_count, status });
    w.run({
      tables: [table('products', 400), table('products', 12), table('customers', 30), table('suppliers', 9, 'skipped'), table(null, 5), { ...table('products', 77), decided_by: { replaced_by: 3 } }],
    });
    const [row] = (await w.as(ALL).list()).data;
    expect(row.modules).toEqual([{ target: 'products', count: 412 }, { target: 'customers', count: 30 }]);
  });

  it('dice qué pasó con el adjunto de Vex', async () => {
    const w = world();
    w.run({ sources: [{ file_name: 'a.xlsx', chat_attachment_kept: 'deleted' }, { file_name: 'b.xlsx', chat_attachment_kept: 'linked' }] });
    const [row] = (await w.as(ALL).list()).data;
    expect(row.files.map((f) => f.chat_attachment)).toEqual(['deleted', 'linked']);
  });

  it('pagina la unión sin repetir ni saltar filas, aunque tengan la misma hora', async () => {
    const w = world();
    for (let i = 0; i < 7; i++) {
      w.run({});
      w.log({ created_at: new Date('2026-12-04T15:00:00Z') });
    }
    const seen: string[] = [];
    for (const page of [1, 2, 3]) {
      const got = await w.as(ALL).list({ page, limit: 5 });
      expect([got.total, got.page, got.limit]).toEqual([14, page, 5]);
      seen.push(...got.data.map((r) => r.key));
    }
    expect(seen).toHaveLength(14);
    expect(new Set(seen).size).toBe(14);
    expect((await w.as(ALL).list({ page: 4, limit: 5 })).data).toEqual([]);
  });

  describe('filtros', () => {
    const vias = async (w: ReturnType<typeof world>, query: Partial<QueryImportHistoryDto>) => {
      const page = await w.as(ALL).list(query);
      expect(page.total).toBe(page.data.length);
      return page.data.map((r) => `${r.via}:${r.status}`).sort();
    };

    it('por vía, también las cargas sin sesión', async () => {
      const w = world();
      w.run({});
      w.log({ session_id: null });
      w.log({ session_id: 'x1' });
      w.log({ session_id: 'bi_1' });
      expect(await vias(w, { via: 'importer' })).toEqual(['importer:completed']);
      expect(await vias(w, { via: 'template' })).toEqual(['template:completed', 'template:completed']);
      expect(await vias(w, { via: 'vex' })).toEqual(['vex:completed']);
    });

    it('una importación hecha en Vex sale como «Vex», con su número, y se abre', async () => {
      const w = world();
      w.run({ origin: 'vex', number: 31, status: 'ready' });
      w.run({ number: 32 });
      w.log({ session_id: 'bi_1' });

      const vex = await w.as([USE, LEGACY]).list({ via: 'vex' });
      expect([vex.total, vex.data.length]).toEqual([2, 2]);
      expect(vex.data[0]).toMatchObject({
        via: 'vex',
        number: 31,
        public_id: PUBLIC(1),
        log_id: null,
        can_open: true,
        available_actions: ['discard'],
      });
      expect(vex.data[1]).toMatchObject({ via: 'vex', public_id: null, log_id: 1 });
      expect(await vias(w, { via: 'importer' })).toEqual(['importer:completed']);
      expect(await vias(w, { via: 'template' })).toEqual([]);
      expect((await w.as(ALL).list()).data.map((r) => r.via).sort()).toEqual(['importer', 'vex', 'vex']);
      // Whoever only opens the old loads does not see it by filtering by «Vex».
      expect((await w.as([LEGACY]).list({ via: 'vex' })).data.map((r) => r.public_id)).toEqual([null]);
    });

    it('el buscador y el prefijo «bi_» leen «_», «%» y «\\» como texto', async () => {
      const w = world();
      const file = (file_name: string) => ({ sources: [{ file_name, chat_attachment_kept: null }] });
      w.run(file('lista_1.xlsx'));
      w.run(file('listaX1.xlsx'));
      w.run(file('iva 100%.xlsx'));
      w.log({ file_name: 'lista_1.csv', session_id: 'biz-7' });
      w.log({ file_name: 'listaX1.csv', session_id: 'bi_7' });
      w.log({ file_name: 'iva 1005.csv' });
      const names = async (query: Partial<QueryImportHistoryDto>) =>
        (await w.as(ALL).list(query)).data.flatMap((r) => r.files.map((f) => f.name)).sort();

      expect(await names({ search: 'a_1' })).toEqual(['lista_1.csv', 'lista_1.xlsx']);
      expect(await names({ search: '100%' })).toEqual(['iva 100%.xlsx']);
      expect(await names({ search: '%' })).toEqual(['iva 100%.xlsx']);
      expect(await names({ search: '\\' })).toEqual([]);
      expect(await names({ search: 'LISTA' })).toHaveLength(4);
      expect(await names({ via: 'vex' })).toEqual(['listaX1.csv']);
      expect(await names({ via: 'template' })).toEqual(['iva 1005.csv', 'lista_1.csv']);
    });

    it('por estado, en las dos fuentes; una cerrada con filas pendientes es «Cargada en parte»', async () => {
      const w = world();
      w.run({ status: 'ready' });
      w.run({ status: 'applying' });
      w.run({ status: 'completed' });
      w.run({ status: 'completed', close_reason: 'user_closed' });
      w.run({ status: 'completed', close_reason: 'auto_closed' });
      w.run({ status: 'expired' });
      w.log({ status: 'running' });
      w.log({ status: 'partial' });
      expect(await vias(w, { status: 'draft' })).toEqual(['importer:ready']);
      expect(await vias(w, { status: 'running' })).toEqual(['importer:applying', 'template:running']);
      expect(await vias(w, { status: 'completed' })).toEqual(['importer:completed', 'importer:completed']);
      expect(await vias(w, { status: 'partial' })).toEqual(['importer:completed', 'template:partial']);
      expect(await vias(w, { status: 'discarded' })).toEqual(['importer:expired']);
    });

    it('por módulo y por nombre de archivo', async () => {
      const w = world();
      w.run({});
      w.log({ upload_type: 'products', file_name: 'Lista PRECIOS.xlsx' });
      w.log({ upload_type: 'customers_ai' });
      expect(await vias(w, { module: 'products' })).toEqual(['importer:completed', 'template:completed']);
      expect(await vias(w, { module: 'customers' })).toEqual(['template:completed']);
      expect(await vias(w, { module: 'expenses' })).toEqual([]);
      expect(await vias(w, { search: ' precios ' })).toEqual(['template:completed']);
    });

    it('un filtro nunca amplía lo que se ve', async () => {
      const w = world();
      w.run({ user_id: LUIS });
      w.log({});
      for (const query of [{ via: 'importer' }, { via: 'template' }, { status: 'completed' }, { module: 'products' }] as const) {
        expect((await w.as([USE]).list(query)).total).toBe(0);
      }
    });
  });

  it('las estadísticas son del mes calendario de la tienda, no del mes UTC', async () => {
    const w = world();
    // 30 nov., 11 p. m. in Bogotá (already 1 dic. in UTC): November.
    w.run({ counters: { created: 100 }, created_at: new Date('2026-12-01T04:00:00Z') });
    w.run({ counters: { created: 3, updated: 2, skipped: 9 }, created_at: new Date('2026-12-01T05:00:00Z') });
    w.log({ successful_rows: 40, created_at: new Date('2026-12-01T04:59:00Z') });
    const { stats } = await w.as(ALL).list({ via: 'vex' });
    expect(stats).toEqual({ imports: 1, records: 5, ai_percent: null, undoable: null });
  });

  it('IA y «Se pueden deshacer» salen con su entrega: la IA, apagada; deshacer, a quien puede (O2)', async () => {
    const w = world();
    w.run({ ai_usage: { llm_tokens: 1800 }, counters: { created: 5 }, undo_until: new Date('2026-12-11T00:00:00Z') });
    w.run({ undo_until: new Date('2026-12-09T00:00:00Z') });
    expect((await w.as(ALL).list()).stats).toMatchObject({ ai_percent: null, undoable: null });
    expect((await w.as([...ALL, 'store:imports:revert']).list()).stats).toMatchObject({ ai_percent: null, undoable: 1 });

    const scope = IMPORT_ENABLED_SCOPE as { free_text: boolean };
    scope.free_text = true;
    try {
      const page = await w.as([...ALL, 'store:imports:revert']).list();
      expect(page.stats).toMatchObject({ ai_percent: 18, undoable: 1 });
      expect(page.data.map((r) => r.ai_percent)).toEqual([null, 18]);
      w.pool.getStatus.mockRejectedValue(new Error('redis'));
      expect((await w.as(ALL).list()).stats.ai_percent).toBeNull();
    } finally {
      scope.free_text = false;
    }
  });

  describe('active=true', () => {
    const table = (target_key: string, over: Row = {}) => ({
      target_key, status: 'applying', row_count: 1, movement: 'create', column_map: [], ...over,
    });

    it('sin :use y con store:products:create recibe solo el tipo y el estado de lo que bloquea productos', async () => {
      const w = world();
      w.run({ status: 'applying', tables: [table('products'), table('customers'), table('suppliers')] });
      w.run({ status: 'completed' });
      w.run({ ...STORE_B, status: 'applying', tables: [table('products')] });
      expect(await w.as(['store:products:create'], LUIS).active()).toEqual([{ lock_type: 'products', status: 'applying' }]);
    });

    it('403 sin :use ni permiso de escritura de ningún tipo', async () => {
      const w = world();
      w.run({ status: 'applying' });
      await forbidden(w.as([READ, LEGACY]).active());
      await forbidden(w.as(['store:recipes:create']).active());
    });

    it('con :use ve todos los tipos; el enlace solo si puede abrir el run', async () => {
      const w = world();
      w.run({ status: 'reverting', tables: [table('customers')] });
      expect(await w.as([USE]).active()).toEqual([{ lock_type: 'customers', status: 'reverting', public_id: PUBLIC(1) }]);
      expect(await w.as([USE], LUIS).active()).toEqual([{ lock_type: 'customers', status: 'reverting' }]);
      expect(await w.as([USE, READ], LUIS).active()).toEqual([
        { lock_type: 'customers', status: 'reverting', public_id: PUBLIC(1) },
      ]);
    });

    it('la «Cantidad» de una tabla de Productos también ocupa los ajustes de inventario; una hoja omitida, nada', async () => {
      const w = world();
      w.run({
        status: 'applying',
        tables: [table('products', { column_map: [{ column: 'Cant', movement: 'initial_stock' }, null] }), table('employees', { status: 'skipped' })],
      });
      expect((await w.as([USE]).active()).map((a) => a.lock_type)).toEqual(['inventory_adjustments', 'products']);
    });

    it('cada tipo que un run bloquea tiene su permiso de escritura', () => {
      const types = new Set(Object.values(IMPORT_LEGACY_LOCK_TYPES).flat());
      expect(Object.keys(IMPORT_LOCK_TYPE_PERMISSIONS).sort()).toEqual([...types].sort());
      expect(IMPORT_LOCK_TYPE_PERMISSIONS).toEqual({
        customers: 'store:customers:create',
        employees: 'store:payroll:employees:bulk:upload',
        inventory_adjustments: 'store:inventory:adjustments:create',
        products: 'store:products:create',
      });
    });
  });

  describe('origen de un registro: «Creado por la importación #12» (e2-11)', () => {
    it('la importación que lo creó, de quien sea, con solo su id público y su número', async () => {
      const w = world();
      w.item(w.run({ number: 12, user_id: LUIS }));
      expect(await w.as([READ]).origin('products', 77)).toEqual({ public_id: PUBLIC(1), number: 12 });
    });

    it('ni lo que solo actualizó, ni lo deshecho, ni el mismo id de otro tipo', async () => {
      const w = world();
      const run = w.run({ number: 12 });
      w.item(run, { action: 'updated' });
      w.item(run, { entity_id: 78, revert_status: 'reverted' });
      w.item(run, { entity_id: 79, revert_status: 'blocked' });
      expect(await w.as([READ]).origin('products', 77)).toBeNull();
      expect(await w.as([READ]).origin('products', 78)).toBeNull();
      expect(await w.as([READ]).origin('customers', 79)).toBeNull();
      // No se pudo deshacer: el producto sigue siendo de esa importación.
      expect(await w.as([READ]).origin('products', 79)).toMatchObject({ number: 12 });
    });

    it('lo de otra tienda no existe, y sin store:imports:read es 403', async () => {
      const w = world();
      w.item(w.run({ number: 12 }));
      expect(await w.as([READ], ANA, STORE_B).origin('products', 77)).toBeNull();
      await forbidden(w.as([USE, LEGACY]).origin('products', 77));
    });
  });

  it('todo tipo de carga vieja tiene su módulo', () => {
    expect(Object.keys(BULK_UPLOAD_TYPE_TARGETS).sort()).toEqual([...BULK_UPLOAD_TYPES].sort());
  });
});

describe('ImportHistoryController (u5-05)', () => {
  it('GET store/imports/history, con guard y los permisos de lectura o de escritura de un tipo', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ImportHistoryController)).toBe('store/imports');
    expect(Reflect.getMetadata(PATH_METADATA, ImportHistoryController.prototype.list)).toBe('history');
    expect(Reflect.getMetadata(GUARDS_METADATA, ImportHistoryController)).toContain(PermissionsGuard);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, ImportHistoryController.prototype.list)).toEqual([
      USE,
      READ,
      LEGACY,
      ...Object.values(IMPORT_LOCK_TYPE_PERMISSIONS),
    ]);
  });

  it('se registra antes que ImportsController, o «history» llegaría como public_id', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ImportsModule } = require('../imports.module');
    const names = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ImportsModule).map((c: { name: string }) => c.name);
    expect(names).toContain('ImportsController');
    expect(names.indexOf('ImportHistoryController')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('ImportHistoryController')).toBeLessThan(names.indexOf('ImportsController'));
  });

  it('active=true responde solo lo que está cargando; sin él, la página con sus estadísticas', async () => {
    const history = {
      active: jest.fn(async () => [{ lock_type: 'products', status: 'applying' }]),
      list: jest.fn(async () => ({ data: [], total: 0, page: 1, limit: 20, stats: { imports: 0 } })),
    };
    const response = { success: jest.fn((data) => ({ data })), paginated: jest.fn((...args: any[]) => ({ meta: args[6] })) };
    const controller = new ImportHistoryController(history as any, response as any);
    expect(await controller.list({ active: 'true' })).toEqual({ data: [{ lock_type: 'products', status: 'applying' }] });
    expect(history.list).not.toHaveBeenCalled();
    expect(await controller.list({ active: 'false' })).toEqual({ meta: { stats: { imports: 0 } } });
  });

  it('GET store/imports/origin, solo con store:imports:read y su consulta validada', async () => {
    expect(Reflect.getMetadata(PATH_METADATA, ImportHistoryController.prototype.origin)).toBe('origin');
    expect(Reflect.getMetadata(PERMISSIONS_KEY, ImportHistoryController.prototype.origin)).toEqual([READ]);
    const errors = (raw: Row) =>
      validateSync(plainToInstance(QueryImportOriginDto, raw, { enableImplicitConversion: true }), {
        whitelist: true,
        forbidNonWhitelisted: true,
      }).map((e) => e.property);
    expect(errors({ entity: 'products', entity_id: '77' })).toEqual([]);
    expect(errors({ entity: 'customers', entity_id: '1', store_id: '2' })).toEqual(['store_id']);
    expect(errors({ entity: 'suppliers', entity_id: '2147483648' }).sort()).toEqual(['entity', 'entity_id']);
    expect(errors({}).sort()).toEqual(['entity', 'entity_id']);

    const history = { originOf: jest.fn(async () => null) };
    const controller = new ImportHistoryController(history as any, { success: (data: unknown) => ({ data }) } as any);
    expect(await controller.origin({ entity: 'products', entity_id: 77 })).toEqual({ data: null });
    expect(history.originOf).toHaveBeenCalledWith('products', 77);
  });

  it('la consulta se valida: ni tienda ajena, ni páginas sin tope, ni filtros inventados', () => {
    const errors = (raw: Row) =>
      validateSync(plainToInstance(QueryImportHistoryDto, raw, { enableImplicitConversion: true }), {
        whitelist: true,
        forbidNonWhitelisted: true,
      }).map((e) => e.property);
    expect(errors({ active: 'true', via: 'vex', status: 'draft', module: 'products', page: '2', limit: '20' })).toEqual([]);
    expect(errors({ store_id: '2' })).toEqual(['store_id']);
    expect(errors({ page: '501' })).toEqual(['page']);
    expect(errors({ limit: '51' })).toEqual(['limit']);
    expect(errors({ via: 'api', status: 'x', module: 'y', active: '1' }).sort()).toEqual(['active', 'module', 'status', 'via']);
  });
});
