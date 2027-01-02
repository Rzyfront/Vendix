import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { CrmSegmentMembersService } from '../../../customers/crm/segments/crm-segment-members.service';
import type { ImportApplyPageCtx } from '../../apply/import-apply.types';
import { ImportCascadeService } from '../../classify/cascade/import-cascade.service';
import { RegistryCascadeTargetCatalog } from '../../classify/cascade/target-catalog';
import {
  IMPORT_DEFERRED_KINDS,
  importHandlerPermissionProblems,
  type ImportFormatClass,
  type ImportRunItem,
  type ImportStagingRow,
  type ImportTargetKey,
} from '../../contracts/imports-contract';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { CustomersImportTargetAdapter } from '../party/customers-import-target.adapter';
import { CustomersImportTarget, SuppliersImportTarget } from '../party/party-import-target.handler';
import { SuppliersImportTargetAdapter } from '../party/suppliers-import-target.adapter';
import { PriceTierOverridesImportTarget } from '../price-tier-overrides.import-target';
import { ProductsImportTargetAdapter } from '../products-import-target.adapter';
import { CrmSegmentMembersImportTarget } from './crm-segment-members.import-target';

/**
 * u3-20 · segmentos CRM por identificadores (odd/tasks/importador-universal
 * .md §2.3 M12, §5.3.3 «Segmentos CRM»; R7, D4, D10, D11 · S2, S7, S19).
 *
 * Como encargado de mercadeo de una tienda, quiero subir una lista de
 * correos, documentos o teléfonos (Excel, CSV, PDF o la foto de una lista)
 * para que esos clientes entren a un segmento, ver cuáles no son clientes
 * míos y poder deshacerlo sin sacar a los que ya estaban.
 *
 * Pasos en pantalla: Importar → subir la lista → Revisar (los que ya estaban
 * y los que no son clientes se ven con su motivo) → Cargar → CRM →
 * Segmentos: el segmento creció solo con los nuevos → Deshacer: salen solo
 * esos.
 *
 * The Postgres block needs a disposable database (two-store harness):
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/crm-segments/crm-segment-members.import-target.spec.ts
 */

const staging = (id: number, data: Record<string, unknown>, extra: Partial<ImportStagingRow> = {}): ImportStagingRow =>
  ({
    id,
    run_id: 7,
    table_id: '1',
    row_ref: `1:s1:${id}`,
    row_number: id,
    group_key: null,
    action: 'create',
    status: 'valid',
    existing_id: null,
    data,
    issues: [],
    ...extra,
  }) as unknown as ImportStagingRow;

const forbidden = (name: string): never =>
  new Proxy({}, { get: (_t, prop) => { throw new Error(`${name}.${String(prop)} must not be used`); } }) as never;

const as = <T>(store: { store_id: number; organization_id: number; user_id: number }, fn: () => Promise<T>) =>
  RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: false, permissions: [] } as never, fn);

const STORE = { store_id: 1, organization_id: 1, user_id: 9 };

const PHONE = '3001234567';

/** Segments and members answered by table name; the matcher by a fixed map. */
function unit(
  segments: { id: number; name: string }[],
  customers: Record<string, number>,
  current: { segment_id: number; customer_id: number; created_by_user_id: number | null }[] = [],
  shared: Record<string, number[]> = {},
) {
  // The document and the phone are each looked for in their own column.
  const people = [
    ...Object.entries(customers).flatMap(([value, id]) => (shared[value] ? [] : [{ value, id }])),
    ...Object.entries(shared).flatMap(([value, ids]) => ids.map((id) => ({ value, id }))),
  ].map(({ value, id }) => ({ id, document: value === PHONE ? '' : value, phone: value === PHONE ? value : '' }));
  const db = {
    $queryRaw: jest.fn(async (query: Prisma.Sql): Promise<unknown[]> => {
      if (query.sql.includes('"store_users"')) return people;
      if (query.sql.includes('"import_staging_rows"')) return [];
      return query.sql.includes('"crm_segment_members"') ? current : segments;
    }),
  };
  const members = {
    matchIdentifiers: jest.fn(async (values: string[]) => ({
      matched: new Map(values.filter((v) => customers[v]).map((v) => [v, customers[v]])),
      not_found: values.filter((v) => !customers[v]),
      shared: new Map(values.filter((v) => shared[v]).map((v) => [v, shared[v]])),
    })),
    addMany: jest.fn(async (_segment: number, ids: number[]) => ({ added: ids.length, already: 0, not_found: [] as number[], total: null })),
  };
  const target = new CrmSegmentMembersImportTarget({ withoutScope: () => db } as never, members as never);
  const ctx = { tx: db, run_public_id: 'r', snapshot: { ...STORE } } as unknown as ImportApplyPageCtx;
  return { target, members, db, ctx };
}

const VIP = { id: 5, name: 'VIP' };
const MAYORISTAS = { id: 6, name: 'Mayoristas' };
const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

describe('CrmSegmentMembersImportTarget · contract', () => {
  it('registers with store:crm_segments:manage to load and to undo; low impact, best effort, after customers', () => {
    const { target } = unit([], {});
    expect(target.requiredPermission).toEqual({ create: ['store:crm_segments:manage'] });
    expect(target.revertPermission).toEqual(['store:crm_segments:manage']);
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect([target.impact(), target.undo, target.atomicity, [...target.dependsOn]]).toEqual(['low', 'best_effort', 'page', ['customers']]);
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.require('crm_segment_members')).toBe(target);
  });
});

describe('CrmSegmentMembersImportTarget · rules of a row', () => {
  const validate = (u: ReturnType<typeof unit>, rows: ImportStagingRow[], decisions: Record<string, string> = {}) =>
    as(STORE, () => u.target.validateRows(rows, { table_id: '1', decisions: decisions as never }));

  it('unknown, without data, two customers in one row, already in the segment and repeated', async () => {
    const u = unit([VIP, MAYORISTAS], { 'ana@x.co': 11, [PHONE]: 12, '900': 11 }, [{ segment_id: 5, customer_id: 12, created_by_user_id: null }]);
    const result = await validate(u, [
      staging(1, { email: 'ana@x.co', segment: 'vip' }),
      staging(2, { email: 'nadie@x.co', segment: 'VIP' }),
      staging(3, { segment: 'VIP' }),
      staging(4, { email: 'ana@x.co', phone: PHONE, segment: 'VIP' }),
      staging(5, { phone: PHONE, segment: 'VIP' }),
      staging(6, { document: 900, segment: 'VIP' }),
      staging(7, { phone: PHONE, segment: 'Mayoristas' }),
    ]);
    expect(result.map((r) => [r.row_id, r.action, codes(r.issues)])).toEqual([
      [1, 'create', []],
      [2, 'error', ['not_found']],
      [3, 'error', ['required']],
      [4, 'error', ['match_conflict']],
      [5, 'skip', ['already_member']],
      [6, 'skip', ['duplicate_in_file']],
      [7, 'create', []],
    ]);
    expect(result[1].issues[0].message).toBe('No es cliente de esta tienda');
    // The count of the run reads it as «ya existía».
    expect(result[4].existing_id).toBe(12);
  });

  it('one datum matches and another is not on file → loads with a warning', async () => {
    const u = unit([VIP, MAYORISTAS], { [PHONE]: 12 });
    const [row] = await validate(u, [staging(1, { document: '99', phone: PHONE, segment: 'VIP' })]);
    expect([row.action, row.status, codes(row.issues)]).toEqual(['create', 'warning', ['partial_match']]);
  });

  it('that customer is already in the segment → does not enter, and the row still says a datum is of nobody', async () => {
    const u = unit([VIP, MAYORISTAS], { [PHONE]: 12 }, [{ segment_id: 5, customer_id: 12, created_by_user_id: null }]);
    const [row] = await validate(u, [staging(1, { document: '99', phone: PHONE, segment: 'VIP' })]);
    expect([row.action, row.status, codes(row.issues)]).toEqual(['skip', 'warning', ['already_member', 'partial_match']]);
  });

  it('that customer repeats another row of the file → enters once, and the row still says a datum is of nobody', async () => {
    const u = unit([VIP, MAYORISTAS], { 'ana@x.co': 12, [PHONE]: 12 });
    const [first, again] = await validate(u, [staging(1, { email: 'ana@x.co', segment: 'VIP' }), staging(2, { document: '99', phone: PHONE, segment: 'VIP' })]);
    expect([first.action, codes(first.issues)]).toEqual(['create', []]);
    expect([again.action, again.status, codes(again.issues)]).toEqual(['skip', 'warning', ['duplicate_in_file', 'partial_match']]);
  });

  it('segment: column, card, only one of the store; several without either → error', async () => {
    const people = { 'ana@x.co': 11 };
    const row = [staging(1, { email: 'ana@x.co' })];
    expect(codes((await validate(unit([VIP, MAYORISTAS], people), row))[0].issues)).toEqual(['decision_required']);
    expect((await validate(unit([VIP, MAYORISTAS], people), row, { segment: '6' }))[0]).toMatchObject({ action: 'create', status: 'valid' });
    expect(codes((await validate(unit([VIP, MAYORISTAS], people), row, { segment: '99' }))[0].issues)).toEqual(['segment_not_found']);
    expect((await validate(unit([VIP], people), row))[0]).toMatchObject({ action: 'create', status: 'warning', issues: [{ code: 'only_segment' }] });
    expect(codes((await validate(unit([], people), row))[0].issues)).toEqual(['segment_not_found']);
    expect(codes((await validate(unit([VIP], people), [staging(1, { email: 'ana@x.co', segment: 'Otro' })]))[0].issues)).toEqual(['segment_not_found']);
    // Names differ only in an accent: the exact one wins, a third spelling is asked.
    const twins = [{ id: 1, name: 'Médicos' }, { id: 2, name: 'Medicos' }];
    expect((await validate(unit(twins, people), [staging(1, { email: 'ana@x.co', segment: 'Medicos' })]))[0].action).toBe('create');
    expect(codes((await validate(unit(twins, people), [staging(1, { email: 'ana@x.co', segment: 'MEDICOS' })]))[0].issues)).toEqual(['ambiguous']);
  });

  it('a phone two customers share: another datum of the row tells who; alone, or with none in common → error', async () => {
    const u = unit([VIP], { [PHONE]: 12, 'ana@x.co': 11, 'eva@x.co': 13 }, [], { [PHONE]: [11, 12] });
    const result = await validate(u, [
      staging(1, { phone: PHONE, segment: 'VIP' }),
      staging(2, { phone: PHONE, email: 'ana@x.co', segment: 'VIP' }),
      staging(3, { phone: PHONE, email: 'eva@x.co', segment: 'VIP' }),
    ]);
    expect(result.map((r) => [r.action, codes(r.issues)])).toEqual([['error', ['ambiguous']], ['create', []], ['error', ['match_conflict']]]);
  });

  it('a customer repeated in another page of the same validation enters once', async () => {
    const u = unit([VIP], { 'ana@x.co': 11, [PHONE]: 11 });
    const pass = new Map<string, unknown>();
    const page = (row: ImportStagingRow) => as(STORE, () => u.target.validateRows([row], { table_id: '1', pass }));
    const [first] = await page(staging(1, { email: 'ana@x.co', segment: 'VIP' }));
    const [again] = await page(staging(700, { phone: PHONE, segment: 'VIP' }));
    expect([first.action, again.action, codes(again.issues)]).toEqual(['create', 'skip', ['duplicate_in_file']]);
  });

  it('fails closed without a store in the context, or with another store at load', async () => {
    const u = unit([VIP], { 'ana@x.co': 11 });
    const rows = [staging(1, { email: 'ana@x.co' })];
    await expect(u.target.validateRows(rows, { table_id: '1' })).rejects.toThrow('store in the request context');
    await expect(as({ ...STORE, store_id: 2 }, () => u.target.applyPage(rows, u.ctx))).rejects.toThrow('is not the run store');
    expect(u.members.addMany).not.toHaveBeenCalled();
  });

  it('load: a customer somebody else added at the same time is not of the run', async () => {
    const u = unit([VIP], { a: 11, b: 12 });
    u.members.addMany.mockImplementation(async () => {
      u.db.$queryRaw.mockResolvedValue([
        { segment_id: 5, customer_id: 11, created_by_user_id: STORE.user_id },
        { segment_id: 5, customer_id: 12, created_by_user_id: 77 },
      ]);
      return { added: 1, already: 1, not_found: [], total: null };
    });
    const results = await as(STORE, () =>
      u.target.applyPage([staging(1, { identifier: 'a' }), staging(2, { identifier: 'b' })], u.ctx),
    );
    expect(results).toEqual([
      { row_id: 1n, status: 'created', entity_id: 11, effects: [{ kind: 'relation_link', ref_table: 'crm_segments', ref_id: 5 }] },
      { row_id: 2n, status: 'skipped' },
    ]);
  });
});

describe('CrmSegmentMembersImportTarget · classification without AI (competing targets)', () => {
  /** Deferred list as the parent leaves it when it integrates u3-20. */
  const integrated = Object.fromEntries(Object.entries(IMPORT_DEFERRED_KINDS).filter(([key]) => key !== 'crm_segment_members'));
  const cascade = (withSegments: boolean) => {
    const registry = new ImportTargetRegistry();
    // Employees and members come from the legacy profiles of the catalog.
    const inner = (entity: string) => ({ entity, requiredPermission: `store:${entity}:create`, templateColumns: () => [] }) as never;
    registry.register(new CustomersImportTarget(new CustomersImportTargetAdapter(inner('customers'), {} as never)));
    registry.register(new SuppliersImportTarget(new SuppliersImportTargetAdapter(inner('suppliers'), {} as never)));
    registry.register(new ProductsImportTargetAdapter({ entity: 'products' } as never, {} as never, {} as never, new BulkColumnMapperService()));
    registry.register(new PriceTierOverridesImportTarget({} as never, {} as never));
    if (withSegments) registry.register(new CrmSegmentMembersImportTarget({} as never, {} as never));
    return new ImportCascadeService(
      new RegistryCascadeTargetCatalog(registry),
      forbidden('classifier (AI)'),
      forbidden('AI quota'),
      undefined,
      undefined,
      (withSegments ? integrated : IMPORT_DEFERRED_KINDS) as never,
    );
  };
  const classify = async (
    rows: string[][],
    { format = 'sheet' as ImportFormatClass, hint, withSegments = true, ai = true, name = 's1' }: { format?: ImportFormatClass; hint?: ImportTargetKey; withSegments?: boolean; ai?: boolean; name?: string } = {},
  ) => {
    const table = new TableNormalizer({ today: '2026-12-24' }).normalize({ table_key: 's1', locator: name, rows })[0];
    const result = await cascade(withSegments).classify({
      run_id: 7,
      run_public_id: 'run7',
      revision: 1,
      attempt: 1,
      store_id: 1,
      organization_id: 1,
      user_id: 9,
      ...(hint ? { context_hint: hint } : {}),
      ...(ai ? {} : { ai_disabled: true }),
      tables: [{ table_id: 's1', source_id: 1, table_key: 's1', locator: name, sheet_name: name, format, table }],
    });
    return result.tables[0];
  };

  const LIST = [['Correo', 'Segmento'], ['ana@x.co', 'VIP'], ['luis@x.co', 'VIP']];
  const CUSTOMERS = [
    ['Nombre', 'Documento', 'Correo', 'Teléfono', 'Segmento'],
    ['Ana Pérez', '1020304050', 'ana@x.co', '3001112233', 'VIP'],
    ['Luis Gómez', '1020304051', 'luis@x.co', '3001112234', 'Regular'],
  ];

  it.each(['sheet', 'pdf', 'image'] as ImportFormatClass[])('identifiers plus «Segmento» (%s) → segment members by R', async (format) => {
    const t = await classify(LIST, { format });
    expect(t.target).toMatchObject({ key: 'crm_segment_members', decided_by: 'rule' });
    expect(t.movement).toMatchObject({ kind: 'create' });
    expect(t.column_map.map((c) => c.field)).toEqual(['email', 'segment']);
  });

  it('a photo of a list with only documents: coming from the segment decides it; otherwise R never picks segments', async () => {
    const rows = [['Documento'], ['1020304050'], ['1020304051']];
    expect((await classify(rows, { format: 'image', hint: 'crm_segment_members' })).target).toMatchObject({ key: 'crm_segment_members' });
    const alone = await classify(rows, { format: 'image', hint: 'customers' });
    expect(alone.target.key).not.toBe('crm_segment_members');
  });

  it('«Segmento» without a datum of the customer is not a list of members', async () => {
    const rows = (...headers: string[]) => [headers, headers.map((h) => (h === 'Precio' ? '500' : `${h} uno`)), headers.map((h) => (h === 'Precio' ? '600' : `${h} dos`))];
    expect((await classify(rows('Nombre', 'Precio', 'Segmento'), { name: 'Productos', ai: false })).target.key).toBe('products');
    for (const headers of [['Segmento', 'Descripción'], ['Segmento']]) {
      expect((await classify(rows(...headers), { name: 'Hoja1', ai: false })).target.key).not.toBe('crm_segment_members');
    }
  });

  it('zero regression: lists of customers and products classify as before', async () => {
    const PRODUCTS = [['Nombre', 'SKU', 'Precio'], ['Tuerca', 'A1', '500'], ['Perno', 'A2', '600']];
    const cases: [string, string[][], ImportTargetKey | null][] = [
      ['Clientes', CUSTOMERS, 'customers'],
      ['Clientes', CUSTOMERS.map((r) => r.slice(0, 4)), 'customers'],
      // A name that says nothing and a column customers do not know («Segmento»): the person answers (u6-21).
      ['Hoja1', CUSTOMERS, null],
      // Name, document and contact, and nothing else: customers, without asking (QUI-1469).
      ['Hoja1', CUSTOMERS.map((r) => r.slice(0, 4)), 'customers'],
      ['Hoja1', PRODUCTS, 'products'],
      ['Productos', [['Nombre', 'Precio', 'Segmento'], ['Tuerca', '500', 'Hogar'], ['Perno', '600', 'Obra']], 'products'],
    ];
    const outcome = (t: Awaited<ReturnType<typeof classify>>) => ({
      key: t.target.key,
      decided_by: t.target.decided_by,
      movement: t.movement.kind,
      columns: t.column_map.map((c) => c.field),
      open: t.decisions.filter((d) => d.status === 'open').map((d) => d.kind),
    });
    for (const [name, rows, key] of cases) {
      // AI off: what R leaves open must be the same with and without segments.
      const before = outcome(await classify(rows, { name, withSegments: false, ai: false }));
      const after = outcome(await classify(rows, { name, ai: false }));
      expect([name, before.key]).toEqual([name, key]);
      expect(after).toEqual(before);
    }
  });
});

describeTwoStores('CrmSegmentMembersImportTarget · Postgres (two stores)', () => {
  afterAll(() => closeTwoStoreHarness());

  const SCOPED = new Set(['store_users', 'crm_segments', 'crm_segment_members', 'crm_segment_member_events']);

  /** The harness tx with the store scope `StorePrismaService` adds to the CRM tables. */
  const scoped = (tx: Prisma.TransactionClient) =>
    new Proxy(tx as unknown as Record<string, any>, {
      get(target, prop: string) {
        if (prop === 'withoutScope') return () => target;
        if (!SCOPED.has(prop)) return target[prop];
        return new Proxy(target[prop], {
          get: (delegate: any, method: string) =>
            /^(find|update|delete|count)/.test(method)
              ? (args: any = {}) => delegate[method]({ ...args, where: { ...args.where, store_id: RequestContextService.getContext()!.store_id } })
              : delegate[method].bind(delegate),
        });
      },
    });

  const setup = (h: TwoStoreHarness) => {
    const prisma = scoped(h.tx) as never;
    const query = { resolveSaved: async () => null, count: async () => 0 } as never;
    const members = new CrmSegmentMembersService(prisma, query);
    return { members, target: new CrmSegmentMembersImportTarget(prisma, members) };
  };

  let seq = 0;
  const customer = async (h: TwoStoreHarness, store: HarnessStore) => {
    const n = `${process.pid}${Date.now() % 100000}${++seq}`;
    const values = { email: `c-${n}@harness.test`, document_number: `8${n}`, phone: `+57 3${String(seq).padStart(9, '0')}` };
    const id = (await h.insert('users', { organization_id: store.organization_id, username: `c-${n}`, state: 'active', ...values })) as number;
    await h.insert('store_users', { store_id: store.store_id, user_id: id });
    return { id, ...values };
  };
  const segment = (h: TwoStoreHarness, store: HarnessStore, name: string) =>
    h.insert('crm_segments', { store_id: store.store_id, name, filter: { op: 'and', rules: [] }, is_dynamic: false }) as Promise<number>;
  const membersOf = async (h: TwoStoreHarness, segmentId: number) =>
    (await h.tx.crm_segment_members.findMany({ where: { segment_id: segmentId }, select: { customer_id: true } })).map((m) => m.customer_id).sort((x, y) => x - y);

  /** What the runner does with a page: write, then one merged item per customer with its effects. */
  const load = async (h: TwoStoreHarness, target: CrmSegmentMembersImportTarget, run: HarnessRun, data: Record<string, unknown>[]) => {
    const rows = data.map((d, i) => staging(i + 1, d));
    const validations = await as(h.a, () => target.validateRows(rows, { table_id: String(run.table_id), run_id: run.id }));
    const page = rows.map((row, i) => ({ ...row, action: validations[i].action, status: validations[i].status, issues: validations[i].issues }));
    const ctx = { tx: h.tx, run_public_id: run.public_id, snapshot: { ...h.a, run_id: run.id } } as unknown as ImportApplyPageCtx;
    const results = await as(h.a, () => target.applyPage(page as ImportStagingRow[], ctx));
    const items = new Map<number, ImportRunItem>();
    for (const r of results.filter((x) => x.status === 'created')) {
      const entityId = r.entity_id as number;
      const tenant = { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id };
      if (!items.has(entityId)) {
        const applied_at = new Date();
        const base = { ...tenant, table_id: run.table_id, row_ref: `r${r.row_id}`, entity: 'crm_segment_members', entity_id: entityId, action: 'created', movement: 'create', undo_mode: 'best_effort' };
        const id = (await h.insert('import_run_items', { ...base, applied_at })) as number;
        items.set(entityId, { ...base, id, table_id: String(run.table_id), applied_at: applied_at.toISOString(), revert_status: 'pending', before: null, after: null } as unknown as ImportRunItem);
      }
      for (const e of r.effects ?? []) {
        await h.insert('import_run_effects', { ...tenant, item_id: items.get(entityId)!.id, kind: e.kind, ref_table: e.ref_table, ref_id: e.ref_id });
      }
    }
    return { validations, results, items: [...items.values()] };
  };
  const undo = async (h: TwoStoreHarness, target: CrmSegmentMembersImportTarget, run: HarnessRun, items: ImportRunItem[]) => {
    const ctx = { tx: h.tx, revert_public_id: await h.createRevert(run), now: new Date() };
    // The worker without a context: runs as the person who asked for the undo.
    return { later: await target.laterActivity(items, ctx), outcomes: await target.revert(items, [], ctx) };
  };
  const count = <T>(list: T[], test: (x: T) => boolean) => list.filter(test).length;

  it('50 identifiers (45 customers, 5 unknown, 10 already in) → 35 added, 5 row errors, 35 items; the undo removes only those 35', () =>
    withTwoStores(async (h) => {
      const { target } = setup(h);
      const run = await h.createRun(h.a);
      const vip = await segment(h, h.a, 'VIP');
      const people: Awaited<ReturnType<typeof customer>>[] = [];
      for (let i = 0; i < 45; i++) people.push(await customer(h, h.a));
      const before = people.slice(0, 10).map((p) => p.id);
      for (const id of before) await h.insert('crm_segment_members', { store_id: h.a.store_id, segment_id: vip, customer_id: id });
      const data = [
        // Email, document with dots and phone without the country code, mixed in one column.
        ...people.map((p, i) => ({ segment: 'vip', identifier: [p.email.toUpperCase(), `${p.document_number.slice(0, 2)}.${p.document_number.slice(2)}`, p.phone.slice(4)][i % 3] })),
        ...Array.from({ length: 5 }, (_, i) => ({ segment: 'VIP', identifier: `nadie${i}@harness.test` })),
      ];
      const { validations, results, items } = await load(h, target, run, data);
      expect([count(validations, (v) => v.action === 'create'), count(validations, (v) => v.action === 'skip')]).toEqual([35, 10]);
      expect(count(results, (r) => r.status === 'created')).toBe(35);
      expect(results.filter((r) => r.status === 'error').map((r) => r.error?.message)).toEqual(Array(5).fill('No es cliente de esta tienda'));
      expect(items).toHaveLength(35);
      expect(await membersOf(h, vip)).toHaveLength(45);

      const { later, outcomes } = await undo(h, target, run, items);
      expect(later).toEqual([]);
      expect(outcomes.every((o) => o.status === 'reverted' && !o.reason)).toBe(true);
      expect(await membersOf(h, vip)).toEqual([...before].sort((x, y) => x - y));
    }));

  it('removed by somebody else → already_reverted; removed and added again by hand stays; two segments of one customer', () =>
    withTwoStores(async (h) => {
      const { target, members } = setup(h);
      const run = await h.createRun(h.a);
      const [vip, may] = [await segment(h, h.a, 'VIP'), await segment(h, h.a, 'Mayoristas')];
      const [ana, luis, eva] = [await customer(h, h.a), await customer(h, h.a), await customer(h, h.a)];
      const { items } = await load(h, target, run, [
        { email: ana.email, segment: 'VIP' },
        { document: luis.document_number, segment: 'VIP' },
        { phone: eva.phone, segment: 'VIP' },
        { phone: eva.phone, segment: 'Mayoristas' },
      ]);
      expect(items).toHaveLength(3);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await as(h.a, async () => {
        await members.removeMany(vip, [ana.id, luis.id, eva.id]);
        await members.addMany(vip, [luis.id]);
      });
      const { later, outcomes } = await undo(h, target, run, items);
      const [a, l] = items.map((i) => i.id);
      expect(later.map((x) => [x.item_id, x.reason])).toEqual([[a, 'already_reverted'], [l, 'already_reverted']]);
      expect(outcomes.map((o) => [o.status, o.reason])).toEqual([
        ['reverted', 'already_reverted'],
        ['reverted', 'already_reverted'],
        ['reverted', undefined],
      ]);
      expect(await membersOf(h, vip)).toEqual([luis.id]);
      expect(await membersOf(h, may)).toEqual([]);
    }));

  it('a customer or a segment of store B is never used; the window closed or another store undoes nothing', () =>
    withTwoStores(async (h) => {
      const { target } = setup(h);
      const run = await h.createRun(h.a);
      const vip = await segment(h, h.a, 'VIP');
      const other = await segment(h, h.b, 'Solo B');
      const [mine, theirs, sister] = [await customer(h, h.a), await customer(h, h.b), await customer(h, h.c)];
      const { results, items } = await load(h, target, run, [
        { email: theirs.email, segment: 'VIP' },
        { document: sister.document_number, segment: 'VIP' },
        { email: mine.email, segment: 'Solo B' },
        { email: mine.email, segment: 'VIP' },
      ]);
      expect(results.map((r) => [Number(r.row_id), r.status, r.error?.code])).toEqual([
        [1, 'error', 'not_found'],
        [2, 'error', 'not_found'],
        [3, 'error', 'segment_not_found'],
        [4, 'created', undefined],
      ]);
      expect([await membersOf(h, vip), await membersOf(h, other)]).toEqual([[mine.id], []]);

      const ctx = { tx: h.tx, revert_public_id: await h.createRevert(run), now: new Date() };
      expect((await as(h.b, () => target.revert(items, [], ctx)))[0].status).toBe('failed');
      expect((await target.revert(items.map((i) => ({ ...i, store_id: h.b.store_id })), [], ctx))[0]).toMatchObject({ reason: 'not_found' });
      const late = { ...ctx, now: new Date(Date.now() + 8 * 24 * 3600 * 1000) };
      expect((await target.revert(items, [], late))[0]).toMatchObject({ status: 'blocked', reason: 'window_expired' });
      expect(await membersOf(h, vip)).toEqual([mine.id]);
    }));
});
