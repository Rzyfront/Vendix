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
