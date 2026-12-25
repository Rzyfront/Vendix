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
