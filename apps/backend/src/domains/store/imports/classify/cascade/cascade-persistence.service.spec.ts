import { Prisma } from '@prisma/client';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { cascadeCanConfirm } from './can-confirm';
import { ImportCascadePersistenceService } from './cascade-persistence.service';
import type { CascadeRunResult, CascadeTableResult } from './cascade.types';
import { ImportCascadeService } from './import-cascade.service';
import { RegistryCascadeTargetCatalog, StaticCascadeTargetCatalog, defaultMovementImpact } from './target-catalog';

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
  /** `@updatedAt`: every write is later than the one before. */
  let clock = 0;
  const match = (row: Record<string, any>, where: Record<string, any>) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && 'equals' in v) return JSON.stringify(row[k]) === JSON.stringify(v.equals);
      if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).includes(row[k]);
      if (v && typeof v === 'object' && 'notIn' in v) return !(v.notIn as unknown[]).includes(row[k]);
      if (v && typeof v === 'object' && 'not' in v) return row[k] !== v.not;
      return row[k] === v;
    });
  const runs: Record<string, any>[] = [
    { id: 7, store_id: 11, ai_usage: { classifier_calls: 0, llm_tokens: 0, units_charged: 0 } },
  ];
  const db: any = {
    tables,
    decisions,
    runs,
    import_runs: {
      findFirst: jest.fn(async ({ where }) => runs.find((r) => match(r, where)) ?? null),
      updateMany: jest.fn(async ({ where, data }) => {
        const hit = runs.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
    },
    import_tables: {
      findFirst: jest.fn(async ({ where }) => tables.find((r) => match(r, where)) ?? null),
      findMany: jest.fn(async ({ where }) => tables.filter((r) => match(r, where))),
      updateMany: jest.fn(async ({ where, data }) => {
        const hit = tables.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, data, { updated_at: ++clock }));
        return { count: hit.length };
      }),
      create: jest.fn(async ({ data }) => {
        if (tables.some((r) => r.run_id === data.run_id && r.source_id === data.source_id && r.table_key === data.table_key))
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        const row = { id: ++tableId, is_manual: false, updated_at: ++clock, ...data };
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
        column_index: 2,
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
      suggested: { value: 'stock_count', column_index: null, target_key: 'inventory_adjustments', confidence: 0.9, details: null },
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

  it('un XML ya registrado en Documentos recibidos sigue registrado al volver a analizar; el archivo que lo corrige nace sin registrar (u6-23)', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const xml = () => tableResult({ table_key: 'ubl1', target: { key: 'received_documents_xml', decided_by: 'rule', confidence: 1 }, decisions: [] });
    await service.persist(RUN, run([xml()]));
    const received_document = { status: 'registered', at: '2026-12-13T10:00:00Z', document_id: 90 };
    prisma.tables[0].decided_by = { ...prisma.tables[0].decided_by, received_document };
    await service.persist(RUN, run([xml()]));
    expect(prisma.tables[0].decided_by).toMatchObject({ target: { key: 'received_documents_xml' }, received_document });

    const [table] = new TableNormalizer().normalize({ table_key: 'ubl2', locator: 'Factura', rows: [['Raro', 'Cantidad'], ['x', '1'], ['z', '2']] });
    await service.inheritCorrected(RUN, [{ table_id: 'n', source_id: 2, table_key: 'ubl2', locator: 'Factura', format: 'xml', table, corrects: prisma.tables[0].id }]);
    expect(prisma.tables[1].decided_by).toMatchObject({ target: { key: 'received_documents_xml' } });
    expect(prisma.tables[1].decided_by).not.toHaveProperty('received_document');
  });

  it('reanalizar conserva la relación que la persona puso en una columna', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(RUN, run([tableResult({ decisions: [] })]));
    const relation = { to_target: 'suppliers', to_field: 'name' };
    Object.assign(prisma.tables[0].column_map[2], { field: 'supplier', decided_by: 'user', relation });
    await service.persist(RUN, run([tableResult({ decisions: [] })]));
    expect(prisma.tables[0].column_map[2]).toMatchObject({ field: 'supplier', decided_by: 'user', relation });
  });

  it('archivo corregido: nace con lo que la persona decidió, por encabezado, sin tocar la tabla vieja; el reintento no lo repite', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(RUN, run([tableResult()]));
    const card = prisma.decisions.find((d: any) => d.kind === 'column');
    Object.assign(card, { status: 'resolved', chosen: { value: 'sku' }, chosen_by: 'user' });
    prisma.tables[0].layout_ops = [{ op: 'parse', col: 1, decimal: ',' }, { op: 'parse', col: 0, unit: 'kg', suggested_by: 'rule' }];
    const before = JSON.stringify(prisma.tables[0], (_k, v) => (typeof v === 'bigint' ? `${v}` : v));
    const [table] = new TableNormalizer().normalize({
      table_key: 's3',
      locator: 'Hoja1',
      rows: [['Raro', 'Nueva', 'Cantidad'], ['x', 'y', '1'], ['z', 'w', '2']],
    });
    const fixed = { table_id: 'n', source_id: 2, table_key: 's3', locator: 'Hoja1', format: 'sheet' as const, table, corrects: prisma.tables[0].id };
    await service.inheritCorrected(RUN, [fixed, { ...fixed, table_key: 's4', corrects: undefined }]);
    await service.inheritCorrected(RUN, [fixed]);

    expect(prisma.tables).toHaveLength(2);
    expect(JSON.stringify(prisma.tables[0], (_k, v) => (typeof v === 'bigint' ? `${v}` : v))).toBe(before);
    expect(prisma.tables[1]).toMatchObject({ source_id: 2, table_key: 's3', target_key: 'inventory_adjustments', store_id: 11 });
    expect(prisma.tables[1].column_map.map((c: any) => [c.header, c.column_index])).toEqual([['Cantidad', 2], ['Raro', 0]]);
    expect(prisma.tables[1].layout_ops).toEqual([{ op: 'parse', col: 2, decimal: ',' }]);
    expect(prisma.decisions.filter((d: any) => d.table_id === prisma.tables[1].id)).toEqual([
      expect.objectContaining({ kind: 'movement', status: 'open' }),
      expect.objectContaining({ kind: 'column', chosen: { value: 'sku' }, chosen_by: 'user', suggested: expect.objectContaining({ column_index: 0 }) }),
    ]);
    // The person answered something else in the old table after a first try without room.
    await prisma.import_tables.updateMany({ where: { id: prisma.tables[0].id }, data: { target_key: 'products' } });
    await service.inheritCorrected(RUN, [fixed]);
    expect(prisma.tables).toHaveLength(2);
    expect(prisma.tables[1]).toMatchObject({ source_id: 2, target_key: 'products' });
    const live = prisma.decisions.filter((d: any) => d.table_id === prisma.tables[1].id && d.status !== 'obsolete');
    expect(live.map((d: any) => d.kind)).toEqual(['movement', 'column']);
    // Another store never reads it.
    await service.inheritCorrected({ ...RUN, store_id: 99 }, [{ ...fixed, table_key: 's9' }]);
    expect(prisma.tables).toHaveLength(2);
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
          deferred: { label_key: 'imports.deferred.bank_statement', route: '/admin/accounting/bank-reconciliation', phase: 'O5' },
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

  it('guarda la cuenta de filas, la marca de nómina y el motivo de una tabla omitida (u6-21a)', async () => {
    const prisma = memoryPrisma();
    const row_ledger = { received: 2, first_row: 2, last_row: 3, discarded: [{ from: 3, to: 3, reason: 'total' as const }] };
    const aside = { row_ledger, target: { key: null, decided_by: null, confidence: null }, column_map: [], decisions: [] };
    await new ImportCascadePersistenceService(prisma).persist(
      RUN,
      run([
        tableResult({ row_ledger }),
        tableResult({ ...aside, table_id: 'h', table_key: 'h', status: 'unsupported', unsupported_kind: 'hidden_sheet', is_payroll: true }),
        tableResult({ ...aside, table_id: 't', table_key: 't', status: 'skipped', ignored_reason: 'totals' }),
      ]),
    );
    expect(prisma.tables.map((t: any) => [t.is_payroll, t.row_ledger])).toEqual([
      [false, row_ledger],
      [true, row_ledger],
      [false, row_ledger],
    ]);
    expect(prisma.tables[2]).toMatchObject({ status: 'skipped', decided_by: { ignored_reason: 'totals' } });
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
    const split = { op: 'split' as const, column: 'Producto', column_index: 0, pattern: ' talla ', into: ['Producto', 'Talla'] };
    await service.persist(
      RUN,
      run([
        tableResult({
          format_ops: [split],
          decisions: [
            {
              kind: 'format',
              column: 'Producto',
              column_index: 0,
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
    // By column index and literal separator only (§7.6), never the header.
    expect(prisma.tables[0].layout_ops).toEqual([{ op: 'split', col: 0, separator: { text: ' talla ' }, suggested_by: 'classifier' }]);
    const manual = { op: 'parse', col: 3, date_order: 'dmy' };
    prisma.tables[0].layout_ops = [...prisma.tables[0].layout_ops, manual];
    await service.persist(RUN, run([tableResult({ format_ops: [], decisions: [] })]));
    expect(prisma.tables[0].layout_ops).toEqual([manual]);
  });

  it('si la caché (u otro nivel) decide sola una columna que la persona eligió, el reanálisis conserva su elección', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(RUN, run([tableResult()]));
    const column = prisma.decisions.find((d: any) => d.kind === 'column');
    Object.assign(column, { status: 'resolved', chosen: { value: 'sku' }, chosen_by: 'user', chosen_at: new Date('2026-12-13T10:00:00Z') });
    // Re-analysis: the cache decides the column, no card for it.
    await service.persist(RUN, run([tableResult({ decisions: [tableResult().decisions[0]] })]));
    const live = prisma.decisions.filter((d: any) => d.status !== 'obsolete');
    expect(live).toContainEqual(expect.objectContaining({ kind: 'column', status: 'resolved', chosen: { value: 'sku' }, chosen_by: 'user' }));
    expect(prisma.tables[0].column_map[2]).toMatchObject({ column_index: 2, field: 'sku', decided_by: 'user' });
  });

  it('reanálisis: la tarjeta de stock de columna (column_movement) que eligió la persona sigue en column_map y sigue resuelta', async () => {
    const products = (): CascadeTableResult =>
      tableResult({
        target: { key: 'products', decided_by: 'rule', confidence: 0.9 },
        movement: { kind: 'upsert', decided_by: 'rule', confidence: null, alternatives: ['create'] },
        column_map: [
          { column_index: 0, column: 'Nombre', field: 'name', confidence: 1, decided_by: 'rule' },
          { column_index: 1, column: 'Cantidad', field: 'stock_quantity', confidence: 1, decided_by: 'rule' },
        ],
        decisions: [
          {
            kind: 'column_movement',
            column: 'Cantidad',
            column_index: 1,
            impact: 'high',
            status: 'open',
            options: [
              { value: 'initial_stock', label: 'Stock inicial' },
              { value: 'stock_count', label: 'Conteo de inventario' },
              { value: 'ignore', label: 'No importar esta columna' },
            ],
            suggested: null,
            suggested_by: null,
            chosen: null,
            chosen_by: null,
          },
        ],
      });
    for (const [choice, expected] of [
      ['initial_stock', { field: 'stock_quantity', movement: 'initial_stock', decided_by: 'user' }],
      ['ignore', { field: null, decided_by: 'user' }],
    ] as const) {
      const prisma = memoryPrisma();
      const service = new ImportCascadePersistenceService(prisma);
      await service.persist(RUN, run([products()]));
      const card = prisma.decisions.find((d: any) => d.kind === 'column_movement');
      Object.assign(card, { status: 'resolved', chosen: { value: choice }, chosen_by: 'user', chosen_at: new Date('2026-12-13T10:00:00Z') });
      await service.persist(RUN, run([products()]));
      const live = prisma.decisions.filter((d: any) => d.status !== 'obsolete');
      expect(live).toEqual([expect.objectContaining({ kind: 'column_movement', status: 'resolved', chosen: { value: choice }, chosen_by: 'user' })]);
      expect(prisma.tables[0].column_map[1]).toEqual({ column_index: 1, header: 'Cantidad', confidence: expected.field ? 1 : null, ...expected });
      if (choice === 'ignore') expect(prisma.tables[0].column_map[1]).not.toHaveProperty('movement');
    }
  });

  it('una elección de columna o de movimiento hecha bajo OTRO destino no se arrastra; el destino no se sigue aquí', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(RUN, run([tableResult()]));
    const column = prisma.decisions.find((d: any) => d.kind === 'column');
    Object.assign(column, { status: 'resolved', chosen: { value: 'sku' }, chosen_by: 'user' });
    const movement = prisma.decisions.find((d: any) => d.kind === 'movement');
    Object.assign(movement, { status: 'resolved', chosen: { value: 'stock_count' }, chosen_by: 'user' });
    // The table is now products (e.g. the person's target came in through the cascade).
    await service.persist(
      RUN,
      run([
        tableResult({
          target: { key: 'products', decided_by: 'user', confidence: null },
          movement: { kind: 'upsert', decided_by: 'rule', confidence: null, alternatives: ['create'] },
          decisions: [],
        }),
      ]),
    );
    const live = prisma.decisions.filter((d: any) => d.status !== 'obsolete');
    expect(live).toEqual([]);
    expect(prisma.tables[0]).toMatchObject({ target_key: 'products', movement: 'upsert' });
    expect(prisma.tables[0].column_map[2]).toMatchObject({ field: null, decided_by: 'user' });
  });

  it('personTargets lee el destino que la persona eligió en cada tabla del run', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const card = {
      kind: 'target' as const,
      impact: 'low' as const,
      status: 'open' as const,
      options: [{ value: 'products', label: 'Productos' }, { value: 'services', label: 'Servicios' }],
      suggested: null,
      suggested_by: null,
      chosen: null,
      chosen_by: null,
    };
    await service.persist(RUN, run([tableResult({ target: { key: null, decided_by: 'user', confidence: null }, decisions: [card] })]));
    expect(await service.personTargets(RUN, [{ source_id: 1, table_key: 's1' }])).toEqual({});
    Object.assign(prisma.decisions.find((d: any) => d.kind === 'target'), { status: 'resolved', chosen: { value: 'services' }, chosen_by: 'user' });
    expect(await service.personTargets(RUN, [{ source_id: 1, table_key: 's1' }])).toEqual({ '1|s1': 'services' });
    expect(await service.personTargets({ ...RUN, store_id: 99 }, [{ source_id: 1, table_key: 's1' }])).toEqual({});
  });

  it('D15: tras persistir, ningún encabezado queda en import_decisions ni en layout_ops (solo índices, claves y códigos)', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const sensitive = 'Saldo Dairon';
    await service.persist(
      RUN,
      run([
        tableResult({
          column_map: [
            { column_index: 0, column: 'SKU', field: 'sku', confidence: 1, decided_by: 'rule' },
            { column_index: 1, column: sensitive, field: null, confidence: null, decided_by: 'user' },
            { column_index: null, column: 'Saldo Dairon (2)', split_of: 1, field: null, confidence: null, decided_by: 'user' },
          ],
          format_ops: [{ op: 'split', column: sensitive, column_index: 1, pattern: ';', into: [sensitive, 'Saldo Dairon (2)'] }],
          decisions: [
            { ...tableResult().decisions[1], column: sensitive, column_index: 1 },
            { ...tableResult().decisions[1], column: 'Saldo Dairon (2)', column_index: null, split_of: 1 },
            {
              kind: 'format',
              column: sensitive,
              column_index: 1,
              impact: 'low',
              status: 'open',
              options: [{ value: 'split', label: 'Partir en dos columnas por «;»' }, { value: 'keep', label: 'Dejar como está' }],
              suggested: null,
              suggested_by: null,
              chosen: null,
              chosen_by: null,
              details: { format_kind: 'split', separator: ';' },
            },
          ],
        }),
      ]),
    );
    const stored = JSON.stringify([prisma.decisions, prisma.tables[0].layout_ops], (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    expect(stored).not.toContain('Dairon');
    expect(prisma.decisions.map((d: any) => [d.suggested.column_index, d.suggested.split_of])).toEqual([
      [1, undefined],
      [null, 1],
      [1, undefined],
    ]);
    expect(prisma.tables[0].layout_ops).toEqual([{ op: 'split', col: 1, separator: ';', suggested_by: 'rule' }]);
  });

  it('una tabla que el nuevo análisis ya no encuentra queda skipped y sus decisiones obsoletas', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    // A run analysed before §18.4.1 may still hold the derived suppliers table.
    const derived = tableResult({ table_id: 's1~suppliers', table_key: 's1.suppliers' });
    await service.persist(RUN, run([tableResult(), derived]));
    await service.persist(RUN, run([tableResult()]));
    const stale = prisma.tables.find((t: any) => t.table_key === 's1.suppliers');
    expect(stale.status).toBe('skipped');
    expect(prisma.decisions.filter((d: any) => d.table_id === stale.id && d.status !== 'obsolete')).toEqual([]);
    expect(prisma.tables.find((t: any) => t.table_key === 's1').status).toBe('pending');
  });

  it('guarda si la tabla es un historial, salvo que el encabezado lo haya puesto la persona (§18.3)', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const list = tableResult({ stock_history: false });
    await service.persist(RUN, run([list]));
    expect(prisma.tables[0].decided_by).toMatchObject({ stock_history: false });
    // The analysis read other headers than the ones on screen: Revisar looks again.
    prisma.tables[0].layout_ops = [{ op: 'header_row', row_ref: '1:s1:2' }];
    await service.persist(RUN, run([list]));
    expect(prisma.tables[0].decided_by).not.toHaveProperty('stock_history');
  });

  it('lo que la persona ajustó sin tarjeta (módulo, movimiento, campos) sigue igual al volver a analizar', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const plain = tableResult({
      target: { key: 'products', decided_by: 'rule', confidence: 1 },
      movement: { kind: 'upsert', decided_by: 'rule', confidence: null, alternatives: ['create', 'update'] },
      column_map: [
        { column_index: 0, column: 'SKU', field: 'sku', confidence: 1, decided_by: 'rule' },
        { column_index: 1, column: 'Detalle', field: 'name', confidence: 0.95, decided_by: 'rule' },
        { column_index: 2, column: 'Nombre', field: null, confidence: 1, decided_by: 'rule' },
        { column_index: 3, column: 'Nota', field: 'description', confidence: 0.95, decided_by: 'rule' },
      ],
      decisions: [],
    });
    await service.persist(RUN, run([plain]));
    // Columnas: «Nombre» is the name, «Nota» is not imported; the menu: «Crear».
    Object.assign(prisma.tables[0], {
      movement: 'create',
      decided_by: { ...prisma.tables[0].decided_by, movement: { kind: 'create', decided_by: 'user' } },
      column_map: [
        { column_index: 0, header: 'SKU', field: 'sku', decided_by: 'rule' },
        { column_index: 1, header: 'Detalle', field: null, decided_by: 'user' },
        { column_index: 2, header: 'Nombre', field: 'name', decided_by: 'user' },
        { column_index: 3, header: 'Nota', field: null, decided_by: 'user' },
      ],
    });
    await service.persist(RUN, run([plain]));
    expect(prisma.tables[0].movement).toBe('create');
    expect(prisma.tables[0].decided_by.movement).toEqual({ kind: 'create', decided_by: 'user' });
    expect(prisma.tables[0].column_map.map((c: any) => [c.header, c.field])).toEqual([
      ['SKU', 'sku'],
      ['Detalle', null],
      ['Nombre', 'name'],
      ['Nota', null],
    ]);
  });

  it('las tarjetas de las filas (repetidas, inactivos) no son de la cascada: siguen con su respuesta, salvo que cambie el módulo', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    const ids = await service.persist(RUN, { tables: [tableResult()] } as unknown as CascadeRunResult);
    const card = {
      run_id: 7, store_id: 11, table_id: ids.get('s1'), kind: 'duplicate', impact: 'low', options: [],
      suggested: { value: 'keep_last', column: null }, suggested_by: 'rule',
      chosen: { value: 'keep_first' }, chosen_by: 'user', chosen_at: new Date(), status: 'resolved',
    };
    await prisma.import_decisions.createMany({ data: [card] });
    const live = () => prisma.decisions.filter((d: any) => d.kind === 'duplicate' && d.status !== 'obsolete');
    await service.persist(RUN, { tables: [tableResult()] } as unknown as CascadeRunResult);
    expect(live()).toEqual([expect.objectContaining({ chosen: { value: 'keep_first' }, chosen_by: 'user' })]);
    const other = tableResult({ target: { key: 'products', decided_by: 'rule', confidence: 1 } as any });
    await service.persist(RUN, { tables: [other] } as unknown as CascadeRunResult);
    expect(live()).toEqual([]);
  });

  it('la columna que nació de partir otra a mano sigue con su campo al volver a analizar', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(RUN, { tables: [tableResult()] } as unknown as CascadeRunResult);
    const part = { column_index: null, split_of: 2, split_part: 1, header: 'Raro (2)', field: 'quantity', decided_by: 'user' };
    prisma.tables[0].layout_ops = [{ op: 'split', col: 2, separator: ';', parts: 2 }];
    prisma.tables[0].column_map = [...prisma.tables[0].column_map, part];
    await service.persist(RUN, { tables: [tableResult()] } as unknown as CascadeRunResult);
    expect(prisma.tables[0].column_map.at(-1)).toEqual(part);
    // A field goes to one column.
    expect(prisma.tables[0].column_map.map((c: any) => c.field)).toEqual(['sku', null, null, 'quantity']);
  });

  it('una columna sin responder no cuenta como «No importar»: la caché nueva la puede resolver', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(RUN, run([tableResult()]));
    const solved = tableResult({ decisions: [] });
    solved.column_map = solved.column_map.map((c) => (c.column === 'Raro' ? { ...c, field: 'notes', confidence: 1, decided_by: 'cache' } : c));
    await service.persist(RUN, run([solved]));
    expect(prisma.tables[0].column_map[2]).toMatchObject({ header: 'Raro', field: 'notes', decided_by: 'cache' });
  });

  it('una tabla que la persona dejó por fuera sigue por fuera; «Importar esta hoja» manda el módulo elegido', async () => {
    const prisma = memoryPrisma();
    const service = new ImportCascadePersistenceService(prisma);
    await service.persist(RUN, run([tableResult(), tableResult({ table_id: 's2', table_key: 's2', decisions: [] })]));
    Object.assign(prisma.tables[0], { status: 'skipped', decided_by: { target: { key: null, decided_by: 'user' } } });
    Object.assign(prisma.tables[1], { target_key: 'products', decided_by: { target: { key: 'products', decided_by: 'user' } } });
    expect(
      await service.personTargets(RUN, [
        { source_id: 1, table_key: 's1' },
        { source_id: 1, table_key: 's2' },
      ]),
    ).toEqual({ '1|s2': 'products' });
    await service.persist(RUN, run([tableResult(), tableResult({ table_id: 's2', table_key: 's2', decisions: [] })]));
    expect(prisma.tables[0]).toMatchObject({ status: 'skipped', decided_by: { target: { key: null, decided_by: 'user' } } });
    expect(prisma.decisions.filter((d: any) => d.table_id === prisma.tables[0].id && d.status === 'open')).toEqual([]);
    expect(prisma.tables[1].status).toBe('pending');
  });

  it('de punta a punta: la persona pasa una hoja de Productos a Inventario y «Reintentar análisis» abre el movimiento de alto impacto', async () => {
    const prisma = memoryPrisma();
    const persistence = new ImportCascadePersistenceService(prisma);
    const inventory = {
      key: 'inventory_adjustments' as const,
      fields: [
        { key: 'sku', label: 'SKU', type: 'string' as const, required: true, synonyms: ['sku', 'codigo'] },
        { key: 'quantity', label: 'Cantidad', type: 'number' as const, required: true, synonyms: ['cantidad', 'stock'] },
      ],
      required_groups: [['sku'], ['quantity']],
      movements: ['initial_stock', 'stock_count', 'stock_adjustment'] as const,
      impact: defaultMovementImpact,
    };
    const catalog = new StaticCascadeTargetCatalog([
      ...new RegistryCascadeTargetCatalog().list().filter((s) => s.key !== 'inventory_adjustments'),
      { ...inventory, movements: [...inventory.movements] },
    ]);
    const quota = { check: jest.fn(async () => ({ allowed: false })), charge: jest.fn() };
    const cascade = new ImportCascadeService(catalog, {} as any, quota as any, undefined, undefined, {}, persistence);
    const [normalized] = new TableNormalizer({ today: '2026-12-13' }).normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Nombre', 'Sku', 'Precio', 'Cantidad'], ['Arroz', 'A1', '3000', '10'], ['Frijol', 'F1', '5000', '4']],
    });
    const input = {
      ...RUN,
      revision: 1,
      attempt: 1,
      tables: [{ table_id: 's1', source_id: 1, table_key: 's1', locator: 'Hoja1', format: 'sheet' as const, table: normalized }],
    };
    await cascade.run(input);
    expect(prisma.tables[0].target_key).toBe('products');
    // In Revisar the person picks «Inventario» on the target card (u2-04 writes it).
    prisma.decisions.push({
      id: 999n, run_id: 7, store_id: 11, organization_id: 5, table_id: prisma.tables[0].id, kind: 'target', impact: 'low',
      options: [{ value: 'products', label: 'Productos' }, { value: 'inventory_adjustments', label: 'Inventario' }],
      suggested: { value: null, column_index: null, target_key: 'products', confidence: null, details: null },
      suggested_by: null, chosen: { value: 'inventory_adjustments' }, chosen_by: 'user', chosen_at: new Date(), status: 'resolved',
    });
    const again = await cascade.run(input);
    expect(prisma.tables).toHaveLength(1);
    expect(prisma.tables[0]).toMatchObject({ target_key: 'inventory_adjustments', movement: null, status: 'pending' });
    expect(prisma.tables[0].column_map.map((c: any) => c.field)).toEqual([null, 'sku', null, 'quantity']);
    const live = prisma.decisions.filter((d: any) => d.status !== 'obsolete');
    expect(live).toContainEqual(expect.objectContaining({ kind: 'target', status: 'resolved', chosen: { value: 'inventory_adjustments' }, chosen_by: 'user' }));
    expect(live).toContainEqual(expect.objectContaining({ kind: 'movement', impact: 'high', status: 'open' }));
    expect(cascadeCanConfirm(again.tables)).toBe(false);
    expect(quota.charge).not.toHaveBeenCalled();
  });

  it('techo de 20 llamadas K por RUN: un reanálisis cuenta las llamadas ya hechas (import_runs.ai_usage.classifier_calls)', async () => {
    const prisma = memoryPrisma();
    prisma.runs[0].ai_usage = { classifier_calls: 19, llm_tokens: 42, units_charged: 3 };
    const persistence = new ImportCascadePersistenceService(prisma as any);
    const quota = {
      check: jest.fn(async () => ({ allowed: true })),
      charge: jest.fn(async () => ({ tokens: 10, estimated: false })),
    };
    // Unusable answer that reached the provider: counted and charged (D1).
    const classifier = {
      openBudget: jest.fn(async () => ({})),
      askPayload: jest.fn(async () => ({
        answers: {},
        reason: 'invalid_response',
        usage: { requests: 1, prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        latency_ms: 1,
      })),
    };
    const cascade = new ImportCascadeService(
      new RegistryCascadeTargetCatalog(),
      classifier as any,
      quota as any,
      undefined,
      undefined,
      {},
      persistence,
    );
    const odd = [['Desc art', 'Ref int', 'Vlr pub'], ['Camiseta', 'CAM-1', '25000'], ['Pantalón', 'PAN-2', '60000']];
    const normalizer = new TableNormalizer({ today: '2026-12-13' });
    const tables = ['s1', 's2'].map((key) => ({
      table_id: key,
      source_id: 1,
      table_key: key,
      locator: key,
      format: 'sheet' as const,
      table: normalizer.normalize({ table_key: key, locator: key, rows: odd })[0],
    }));
    const result = await cascade.run({ ...RUN, revision: 2, attempt: 1, tables });
    // 19 earlier calls in this run: only ONE more fits under the ceiling.
    expect(classifier.askPayload).toHaveBeenCalledTimes(1);
    expect(result.k.calls).toBe(1);
    expect(result.k_stopped).toBe('call_cap');
    expect(result.tables.find((t) => t.table_id === 's2')!.target).toMatchObject({ key: null, reason: 'call_cap' });
    // The run keeps the count (other keys of ai_usage untouched).
    expect(prisma.runs[0].ai_usage).toEqual({ classifier_calls: 20, llm_tokens: 42, units_charged: 3 });
    // A new analysis of the same run gets no K call at all.
    const again = await cascade.run({ ...RUN, revision: 3, attempt: 1, tables });
    expect(classifier.askPayload).toHaveBeenCalledTimes(1);
    expect(again.k_stopped).toBe('call_cap');
    expect(prisma.runs[0].ai_usage.classifier_calls).toBe(20);
  });
});
