import { CustomersBulkEditController } from './customers-bulk-edit.controller';

/** QUI-1411 — «Cumple alguno» y «Cumple todos» en segmentos. */
describe('CustomersBulkEditController · segmentos', () => {
  const MEMBERS: Record<number, number[]> = { 1: [10, 11], 2: [11, 12] };

  const customerIdsFor = async (query: object, existing = [1, 2]) => {
    const bulk = { listIds: jest.fn().mockResolvedValue({}) };
    const controller = new CustomersBulkEditController(
      bulk as never,
      {
        segmentsOfStore: jest.fn(async (_storeId: number, ids: number[]) =>
          ids
            .filter((id) => existing.includes(id))
            .map((id) => ({ id, filter: null, is_dynamic: false })),
        ),
      } as never,
      {
        resolveSaved: jest.fn(async (segment: { id: number }) => segment.id),
        memberIds: jest.fn(async (id: number) => MEMBERS[id]),
      } as never,
      { success: (data: unknown) => data } as never,
    );
    await controller.ids({ user: { store_id: 2 } } as never, query as never);
    return bulk.listIds.mock.calls[0][1].customer_ids;
  };

  it('alguno: quien esté en cualquiera de los segmentos', async () => {
    expect(await customerIdsFor({ segment_ids: [1, 2] })).toEqual([10, 11, 12]);
  });

  it('todos: solo quien esté en cada uno', async () => {
    expect(
      await customerIdsFor({ segment_ids: [1, 2], segment_match: 'all' }),
    ).toEqual([11]);
  });

  it('todos con un segmento que ya no existe: nadie', async () => {
    expect(
      await customerIdsFor({ segment_ids: [1, 2], segment_match: 'all' }, [1]),
    ).toEqual([]);
  });

  it('sin segmentos no limita a nadie', async () => {
    expect(await customerIdsFor({})).toBeUndefined();
  });
});
