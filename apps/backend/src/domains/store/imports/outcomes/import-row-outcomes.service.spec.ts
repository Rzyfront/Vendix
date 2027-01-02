import { ImportRowOutcomesService } from './import-row-outcomes.service';

/**
 * Como dueño de una tienda, si un reintento no llegó a cargar nada, quiero
 * poder reintentar otra vez las mismas filas (u5-04a).
 */
describe('reintentos que muestra el resultado (u5-04a)', () => {
  const linksOf = async (status: string) => {
    const child = { public_id: 'imp_2', number: 124, row_count: 3, tally: null };
    const prisma = {
      import_runs: {
        findMany: jest.fn(async ({ where }: any) => (where.status.notIn.includes(status) ? [] : [child])),
      },
    };
    const run = { id: 1, tally: null, parent_run_id: null, row_count: 10 };
    return (await new ImportRowOutcomesService(prisma as any).count(run as any)).retries;
  };

  it.each(['failed', 'cancelled', 'expired', 'reverted'])('uno %s no cuenta: sus filas se pueden reintentar', async (status) => {
    expect(await linksOf(status)).toEqual([]);
  });

  it.each(['ready', 'applying', 'completed', 'partial'])('uno %s se enlaza', async (status) => {
    expect(await linksOf(status)).toEqual([
      { public_id: 'imp_2', number: 124, rows: 3, text: '3 reintentadas en la importación #124' },
    ]);
  });
});

/**
 * Como contador que reemplazó sus saldos iniciales, quiero que la importación
 * anterior diga cuál la reemplazó y no que yo la deshice (u3-10).
 */
describe('importación reemplazada por otra (u3-10)', () => {
  const by = { public_id: 'imp_9', number: 131 };
  const replacedBy = async (status: string, reverts: unknown[]) => {
    const prisma = { import_runs: { findMany: jest.fn(async () => []) }, import_reverts: { findMany: jest.fn(async () => reverts) } };
    const run = { id: 1, tally: null, parent_run_id: null, row_count: 10, status };
    return (await new ImportRowOutcomesService(prisma as any).count(run as any)).replaced_by;
  };
  const replaced = { scope_detail: { reason: 'replaced', replaced_by: by }, counts: { reverted: 1 } };

  it.each(['reverted', 'partially_reverted'])('%s: dice el número', async (status) => {
    expect(await replacedBy(status, [replaced])).toEqual(by);
    // A later try that undid nothing does not change who did it.
    expect(await replacedBy(status, [{ scope_detail: {}, counts: { reverted: 0 } }, replaced])).toEqual(by);
  });

  it('deshecha a mano, guardada antes de este dato o viva: no dice nada', async () => {
    expect(await replacedBy('reverted', [{ scope_detail: {}, counts: { reverted: 3 } }, replaced])).toBeUndefined();
    expect(await replacedBy('reverted', [{ scope_detail: { reason: 'replaced' }, counts: { reverted: 1 } }])).toBeUndefined();
    expect(await replacedBy('completed', [replaced])).toBeUndefined();
  });
});

/**
 * Como dueño de una tienda, quiero leer por qué un producto quedó sin su
 * inventario también en una importación de antes (u6-29).
 */
describe('motivos guardados del inventario que no se cargó (u6-29)', () => {
  it('una importación vieja con «stock_busy» se sigue leyendo; los actualizados van aparte de los creados', async () => {
    const outcomes = { created: 2, updated: 1 };
    const table = { table_id: '5', source_id: 1, received: 3, outcomes, created_without_stock: 2, stock_reasons: { stock_busy: 2 } };
    const prisma = {
      import_runs: { findMany: jest.fn(async () => []) },
      import_decisions: { findMany: jest.fn(async () => []) },
      import_tables: { findMany: jest.fn(async () => [{ id: 5n, target_key: 'products', locator: 'Hoja1' }]) },
      import_sources: { findMany: jest.fn(async () => [{ id: 1, file_name: 'lista.xlsx' }]) },
    };
    const read = async (patch: Record<string, unknown>) => {
      const tally = { version: 1, tables: [{ ...table, ...patch }], total: { received: 3, outcomes, created_without_stock: 2 }, uncounted_tables: 0 };
      const { tally: shown } = await new ImportRowOutcomesService(prisma as any).count({ id: 1, tally, parent_run_id: null, row_count: 3 } as any);
      return shown!.tables[0];
    };
    const text = 'Otra operación estaba usando el producto en ese momento.';
    const old = await read({});
    expect(old.stock_reasons).toEqual([{ code: 'stock_busy', count: 2, text }]);
    expect(old).not.toHaveProperty('updated_stock_reasons');
    const now = await read({ updated_without_stock: 1, updated_stock_reasons: { stock_busy: 1 } });
    expect([now.stock_reasons, now.updated_stock_reasons]).toEqual([[{ code: 'stock_busy', count: 2, text }], [{ code: 'stock_busy', count: 1, text }]]);
  });
});

/**
 * Como dueño de una tienda, quiero ver cuáles son los 2 productos que
 * quedaron sin inventario y por qué, sin descargar un archivo (u5-04).
 */
describe('filas guardadas sin su inventario (u5-04)', () => {
  const row = (row_number: number) => ({
    source_id: 1, table_key: 's1', row_number, outcome: 'created', failure_code: 'stock_not_loaded', matched_by: null, entity: 'products', entity_id: row_number,
  });
  const world = (staged: unknown[]) => ({
    import_decisions: { findMany: jest.fn(async () => []) },
    import_tables: { findMany: jest.fn(async () => [{ id: 5n, source_id: 1, table_key: 's1', target_key: 'products', locator: 'Hoja1' }]) },
    import_sources: { findMany: jest.fn(async () => [{ id: 1, file_name: 'lista.xlsx' }]) },
    import_row_outcomes: { findMany: jest.fn(async () => [row(14), row(20)]), count: jest.fn(async () => 2) },
    import_staging_rows: { findMany: jest.fn(async () => staged) },
  });
  const page = (prisma: unknown, query: object) => new ImportRowOutcomesService(prisma as any).page({ id: 1 }, query as any);
  const notice = (reason?: string) => ({ code: 'stock_not_loaded', ...(reason ? { reason } : {}) });

  it('solo esas filas, cada una con el motivo que dejó la carga', async () => {
    const prisma = world([
      { table_id: 5n, row_number: 14, data: { name: 'Bota roja', sku: 'BO-1' }, errors: [notice(), notice('multi_variant_cell')] },
      { table_id: 5n, row_number: 20, data: { name: ' ', sku: 'BO-2' }, errors: [notice('stock_busy'), { code: 'otro', reason: 'x' }] },
    ]);
    const { data, total } = await page(prisma, { outcome: 'created', without_stock: 'true' });
    expect(prisma.import_row_outcomes.count).toHaveBeenCalledWith({ where: { run_id: 1, outcome: 'created', failure_code: 'stock_not_loaded' } });
    expect(total).toBe(2);
    expect(data.map((r) => r.name)).toEqual(['Bota roja', 'BO-2']);
    expect(data.map((r) => [r.locator, r.row_number, r.reason])).toEqual([
      ['Hoja1', 14, 'La fila trae varias variantes en una celda y no se sabe de cuál es la cantidad.'],
      ['Hoja1', 20, 'Otra operación estaba usando el producto en ese momento.'],
    ]);
  });

  it('sin el detalle de las filas (más de 7 días) se dice el motivo general; sin el filtro no se lee', async () => {
    const purged = world([]);
    const [old] = (await page(purged, { without_stock: 'true' })).data;
    expect(old.reason).toBe('Se guardó el producto, pero no su inventario.');
    expect(old).not.toHaveProperty('name');
    const plain = world([]);
    await page(plain, { outcome: 'created' });
    expect(plain.import_staging_rows.findMany).not.toHaveBeenCalled();
  });
});
