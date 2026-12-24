import { JournalEntriesService } from './journal-entries.service';

/**
 * Como súper administrador en Asientos, quiero que «Hasta» incluya el último
 * día completo, para no perder los asientos automáticos de ese día.
 */
describe('JournalEntriesService (súper admin) — filtro de fechas', () => {
  const ENTRIES = [
    { id: 1, entry_date: new Date('2026-12-05T00:00:00.000Z') }, // manual, 5-dic sin hora
    { id: 2, entry_date: new Date('2026-12-05T20:00:00.000Z') }, // automático, 5-dic 15:00 Bogotá
    { id: 3, entry_date: new Date('2026-12-06T03:00:00.000Z') }, // automático, 5-dic 22:00 Bogotá
    { id: 4, entry_date: new Date('2026-12-06T00:00:00.000Z') }, // manual, 6-dic sin hora
    { id: 5, entry_date: new Date('2026-12-06T15:00:00.000Z') }, // automático, 6-dic 10:00 Bogotá
  ];

  const matches = (row: any, where: any): boolean =>
    Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
      if (key === 'AND') return cond.every((c: any) => matches(row, c));
      if (key === 'OR') return cond.some((c: any) => matches(row, c));
      if (key === 'NOT') return ![cond].flat().some((c: any) => matches(row, c));
      if (key !== 'entry_date') return true;
      const at = row.entry_date.getTime();
      return Object.entries(cond).every(([op, value]: [string, any]) => {
        if (op === 'in') return value.some((d: Date) => d.getTime() === at);
        if (op === 'notIn') return !value.some((d: Date) => d.getTime() === at);
        if (op === 'gte') return at >= value.getTime();
        if (op === 'gt') return at > value.getTime();
        if (op === 'lte') return at <= value.getTime();
        if (op === 'lt') return at < value.getTime();
        if (op === 'not') return at !== value.getTime();
        if (op === 'equals') return at === value.getTime();
        throw new Error(`operador sin cubrir: ${op}`);
      });
    });

  const build = () => {
    const db = {
      accounting_entries: {
        findMany: jest.fn(async ({ where }: any) => ENTRIES.filter((e) => matches(e, where))),
        count: jest.fn(async ({ where }: any) => ENTRIES.filter((e) => matches(e, where)).length),
      },
    };
    const service = new JournalEntriesService(
      { withoutScope: () => db } as any,
      {
        requirePlatformContext: jest
          .fn()
          .mockResolvedValue({ organization_id: 1, accounting_entity_id: 2 }),
      } as any,
    );
    const ids = async (query: any) =>
      (await service.findAll(query)).data.map((e: any) => e.id).sort();
    return { db, ids };
  };

  it('el último día entra completo, con y sin hora guardada', async () => {
    const { ids } = build();
    expect(await ids({ date_from: '2026-12-05', date_to: '2026-12-05' })).toEqual([1, 2, 3]);
    expect(await ids({ date_to: '2026-12-05' })).toEqual([1, 2, 3]);
  });

  it('sólo «Desde» trae desde ese día', async () => {
    const { ids } = build();
    expect(await ids({ date_from: '2026-12-06' })).toEqual([4, 5]);
  });

  it('la búsqueda y las fechas se aplican juntas; sin fechas no filtra', async () => {
    const { db, ids } = build();
    await ids({ search: 'venta', date_to: '2026-12-05' });
    const { where } = db.accounting_entries.findMany.mock.calls[0][0];
    expect(where.OR).toHaveLength(2);
    expect(where.AND).toHaveLength(1);
    expect(await ids({})).toEqual([1, 2, 3, 4, 5]);
  });
});
