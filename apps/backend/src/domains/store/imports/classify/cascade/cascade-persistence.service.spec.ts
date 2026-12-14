import { Prisma } from '@prisma/client';
import { ImportCascadePersistenceService } from './cascade-persistence.service';
import type { CascadeRunResult, CascadeTableResult } from './cascade.types';

/**
 * u2-02 · `import_tables` by upsert on (run_id, source_id, table_key):
 * analysing again never creates tables; decisions are replaced keeping the
 * person's own choices; the masked payload and its sha256 trace.
 */

function memoryPrisma() {
  const tables: Record<string, any>[] = [];
  const decisions: Record<string, any>[] = [];
  let tableId = 0n;
  let decisionId = 0n;
  const match = (row: Record<string, any>, where: Record<string, any>) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).includes(row[k]);
      if (v && typeof v === 'object' && 'notIn' in v) return !(v.notIn as unknown[]).includes(row[k]);
      if (v && typeof v === 'object' && 'not' in v) return row[k] !== v.not;
      return row[k] === v;
    });
  const db: any = {
    tables,
    decisions,
    import_tables: {
      findFirst: jest.fn(async ({ where }) => tables.find((r) => match(r, where)) ?? null),
      findMany: jest.fn(async ({ where }) => tables.filter((r) => match(r, where))),
      updateMany: jest.fn(async ({ where, data }) => {
        const hit = tables.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
      create: jest.fn(async ({ data }) => {
        if (tables.some((r) => r.run_id === data.run_id && r.source_id === data.source_id && r.table_key === data.table_key))
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        const row = { id: ++tableId, is_manual: false, ...data };
        tables.push(row);
        return { id: row.id };
      }),
    },
    import_decisions: {
      findMany: jest.fn(async ({ where }) => decisions.filter((r) => match(r, where))),
      updateMany: jest.fn(async ({ where, data }) => {
        const hit = decisions.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
      createMany: jest.fn(async ({ data }) => {
        for (const d of data) decisions.push({ id: ++decisionId, ...d });
        return { count: data.length };
      }),
    },
  };
  db.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return db;
}

const RUN = { run_id: 7, run_public_id: 'run7', store_id: 11, organization_id: 5, user_id: 2 };

function tableResult(overrides: Partial<CascadeTableResult> = {}): CascadeTableResult {
  return {
    table_id: 's1',
    source_id: 1,
    table_key: 's1',
    locator: 'Hoja1',
    format: 'sheet',
    status: 'classified',
    target: { key: 'inventory_adjustments', decided_by: 'rule', confidence: 0.95 },
    movement: { kind: null, decided_by: null, confidence: null, alternatives: ['initial_stock', 'stock_count'] },
    column_map: [
      { column_index: 0, column: 'SKU', field: 'sku', confidence: 1, decided_by: 'rule' },
      { column_index: 1, column: 'Cantidad', field: 'quantity', confidence: 1, decided_by: 'rule' },
      { column_index: 2, column: 'Raro', field: null, confidence: null, decided_by: 'user' },
    ],
    format_ops: [],
    doubtful_columns: [],
    decisions: [
      {
        kind: 'movement',
        impact: 'high',
        status: 'open',
        options: [
          { value: 'initial_stock', label: 'Stock inicial' },
          { value: 'stock_count', label: 'Conteo de inventario' },
        ],
        suggested: 'stock_count',
        suggested_by: 'classifier',
        chosen: null,
        chosen_by: null,
        confidence: 0.9,
      },
      {
        kind: 'column',
        column: 'Raro',
        impact: 'low',
        status: 'open',
        options: [{ value: 'sku', label: 'SKU' }, { value: 'ignore', label: 'No importar esta columna' }],
        suggested: null,
        suggested_by: null,
        chosen: null,
        chosen_by: null,
        details: { reason: 'pool_paused' },
      },
    ],
    notices: [],
    classifier_payload: null,
    classifier_payload_sha256: null,
    ...overrides,
  };
}

const run = (tables: CascadeTableResult[]): CascadeRunResult => ({ tables, k: { calls: 0, tokens: 0, estimated: false } });

describe('ImportCascadePersistenceService', () => {
  it('reanalizar no crea tablas nuevas: upsert por (run_id, source_id, table_key)', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const first = await service.persist(RUN, run([tableResult()]));
    const second = await service.persist(RUN, run([tableResult()]));
    expect(prisma.tables).toHaveLength(1);
    expect(first.get('s1')).toBe(second.get('s1'));
    expect(prisma.tables[0]).toMatchObject({
      run_id: 7,
      store_id: 11,
      organization_id: 5,
      source_id: 1,
      table_key: 's1',
      target_key: 'inventory_adjustments',
      movement: null,
      status: 'pending',
    });
    expect(prisma.tables[0].column_map).toEqual([
      { column_index: 0, header: 'SKU', field: 'sku', confidence: 1, decided_by: 'rule' },
      { column_index: 1, header: 'Cantidad', field: 'quantity', confidence: 1, decided_by: 'rule' },
      { column_index: 2, header: 'Raro', field: null, confidence: null, decided_by: 'user' },
    ]);
    expect(prisma.tables[0].confidence).toEqual(new Prisma.Decimal('0.950'));
  });

  it('la decisión de stock abierta queda con sus opciones; reanalizar la deja obsoleta y crea la nueva', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(RUN, run([tableResult()]));
    const open = prisma.decisions.filter((d: any) => d.status === 'open');
    expect(open.find((d: any) => d.kind === 'movement')).toMatchObject({
      impact: 'high',
      options: [
        { value: 'initial_stock', label: 'Stock inicial' },
        { value: 'stock_count', label: 'Conteo de inventario' },
      ],
      suggested: { value: 'stock_count', column: null, confidence: 0.9, details: null },
      suggested_by: 'classifier',
      chosen_by: null,
    });
    await service.persist(RUN, run([tableResult()]));
    expect(prisma.decisions.filter((d: any) => d.status === 'obsolete')).toHaveLength(2);
    expect(prisma.decisions.filter((d: any) => d.status === 'open')).toHaveLength(2);
  });

  it('lo que la persona ya eligió en la misma tarjeta sobrevive a un reanálisis', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(RUN, run([tableResult()]));
    const card = prisma.decisions.find((d: any) => d.kind === 'column');
    Object.assign(card, { status: 'resolved', chosen: { value: 'ignore' }, chosen_by: 'user', chosen_at: new Date('2026-12-13T10:00:00Z') });
    await service.persist(RUN, run([tableResult()]));
    const kept = prisma.decisions.filter((d: any) => d.kind === 'column' && d.status !== 'obsolete');
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ status: 'resolved', chosen: { value: 'ignore' }, chosen_by: 'user' });
  });

  it('diferida y no soportada: estado, clave y enlace, sin decisiones', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(
      RUN,
      run([
        tableResult({
          table_id: 'p1',
          table_key: 'p1',
          status: 'deferred',
          deferred_kind: 'bank_statement',
          deferred: { label_key: 'imports.deferred.bank_statement', route: '/admin/accounting/bank-reconciliation', unit: 'u3-14' },
          target: { key: null, decided_by: 'rule', confidence: 1 },
          column_map: [],
          decisions: [],
        }),
        tableResult({
          table_id: 's2',
          table_key: 's2',
          status: 'unsupported',
          unsupported_kind: 'historical_sales',
          target: { key: null, decided_by: 'rule', confidence: 1 },
          column_map: [],
          decisions: [],
        }),
      ]),
    );
    expect(prisma.tables.map((t: any) => [t.table_key, t.status, t.deferred_kind, t.unsupported_kind])).toEqual([
      ['p1', 'deferred', 'bank_statement', null],
      ['s2', 'unsupported', null, 'historical_sales'],
    ]);
    expect(prisma.tables[0].decided_by.deferred).toEqual({
      label_key: 'imports.deferred.bank_statement',
      route: '/admin/accounting/bank-reconciliation',
    });
    expect(prisma.decisions).toHaveLength(0);
  });

  it('guarda la carga útil enmascarada y su sha256 en audit_logs.metadata', async () => {
    const prisma = memoryPrisma();
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const service = new ImportCascadePersistenceService(prisma, audit as any);
    const payload = { table_id: 's1', headers: ['SKU'], sample: [['A1']], masked_columns: [], questions: [] };
    await service.persist(RUN, run([tableResult({ classifier_payload: payload, classifier_payload_sha256: 'a'.repeat(64) })]));
    expect(prisma.tables[0].classifier_payload).toEqual(payload);
    expect(prisma.tables[0].decided_by.classifier_payload_sha256).toBe('a'.repeat(64));
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 11,
        action: 'import_classifier_call',
        metadata: expect.objectContaining({ classifierPayloadSha256: 'a'.repeat(64), run_public_id: 'run7' }),
      }),
    );
  });

  it('layout_ops: las ops hechas a mano sobreviven y las sugeridas se reemplazan', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const split = { op: 'split' as const, column: 'Producto', pattern: ' talla ', into: ['Producto', 'Talla'] };
    await service.persist(
      RUN,
      run([
        tableResult({
          format_ops: [split],
          decisions: [
            {
              kind: 'format',
              column: 'Producto',
              impact: 'low',
              status: 'resolved',
              options: [{ value: 'split', label: 'Partir' }],
              suggested: 'split',
              suggested_by: 'classifier',
              chosen: 'split',
              chosen_by: 'suggested',
            },
          ],
        }),
      ]),
    );
    expect(prisma.tables[0].layout_ops).toEqual([{ ...split, suggested_by: 'classifier' }]);
    const manual = { op: 'date_order', column: 'Fecha', order: 'dmy' };
    prisma.tables[0].layout_ops = [...prisma.tables[0].layout_ops, manual];
    await service.persist(RUN, run([tableResult({ format_ops: [], decisions: [] })]));
    expect(prisma.tables[0].layout_ops).toEqual([manual]);
  });

  it('si la caché (u otro nivel) decide sola lo que la persona eligió, el reanálisis conserva su elección', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const targetCard = {
      kind: 'target' as const,
      impact: 'low' as const,
      status: 'resolved' as const,
      options: [{ value: 'products', label: 'Productos' }, { value: 'services', label: 'Servicios' }],
      suggested: 'products',
      suggested_by: 'classifier' as const,
      chosen: 'products',
      chosen_by: 'suggested' as const,
      confidence: 0.6,
    };
    const products = (decisions: CascadeTableResult['decisions']) =>
      tableResult({
        target: { key: 'products', decided_by: decisions.length ? 'classifier' : 'cache', confidence: 1 },
        movement: { kind: 'upsert', decided_by: 'rule', confidence: null, alternatives: [] },
        decisions,
      });
    await service.persist(RUN, run([products([targetCard, tableResult().decisions[1]])]));
    const card = prisma.decisions.find((d: any) => d.kind === 'target');
    Object.assign(card, { status: 'resolved', chosen: { value: 'services' }, chosen_by: 'user', chosen_at: new Date('2026-12-13T10:00:00Z') });
    const column = prisma.decisions.find((d: any) => d.kind === 'column');
    Object.assign(column, { status: 'resolved', chosen: { value: 'sku' }, chosen_by: 'user' });

    // Re-analysis: the cache decides target and columns, no card for them.
    await service.persist(RUN, run([products([])]));
    const live = prisma.decisions.filter((d: any) => d.status !== 'obsolete');
    expect(live).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'target', status: 'resolved', chosen: { value: 'services' }, chosen_by: 'user' }),
        expect.objectContaining({ kind: 'column', status: 'resolved', chosen: { value: 'sku' }, chosen_by: 'user' }),
      ]),
    );
    expect(prisma.tables[0].target_key).toBe('services');
    expect(prisma.tables[0].column_map[2]).toMatchObject({ header: 'Raro', field: 'sku', decided_by: 'user' });
  });

  it('una tabla que el nuevo análisis ya no encuentra queda skipped y sus decisiones obsoletas', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const derived = tableResult({ table_id: 's1~suppliers', table_key: 's1.suppliers' });
    await service.persist(RUN, run([tableResult(), derived]));
    await service.persist(RUN, run([tableResult()]));
    const stale = prisma.tables.find((t: any) => t.table_key === 's1.suppliers');
    expect(stale.status).toBe('skipped');
    expect(prisma.decisions.filter((d: any) => d.table_id === stale.id && d.status !== 'obsolete')).toEqual([]);
    expect(prisma.tables.find((t: any) => t.table_key === 's1').status).toBe('pending');
  });
});
