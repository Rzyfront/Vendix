import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';

/**
 * FQ1 · TQ1.1 (C-04) — los fallos de asientos automáticos se leen por tenant.
 *
 * Dos organizaciones (10 y 20); la 10 tiene dos tiendas (1 y 2) y un fallo de
 * la organización sin tienda. La tienda 1 solo ve los suyos y los de su
 * organización sin tienda; nunca los de la tienda 2 ni los de la org 20.
 */
type Row = {
  id: number;
  organization_id: number;
  store_id: number | null;
  resolved_at: Date | null;
  created_at: Date;
};

const ROWS: Row[] = [
  { id: 1, organization_id: 10, store_id: 1, resolved_at: null, created_at: new Date('2026-12-01') },
  { id: 2, organization_id: 10, store_id: 2, resolved_at: null, created_at: new Date('2026-12-01') },
  { id: 3, organization_id: 10, store_id: null, resolved_at: null, created_at: new Date('2026-12-01') },
  { id: 4, organization_id: 20, store_id: 5, resolved_at: null, created_at: new Date('2026-12-01') },
  { id: 5, organization_id: 10, store_id: 1, resolved_at: new Date('2026-12-02'), created_at: new Date('2026-12-01') },
];

/** Evalúa el subconjunto de `where` que usa el servicio. */
function matches(row: Row, where: Record<string, any>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return (value as any[]).some((w) => matches(row, w));
    return (row as any)[key] === value;
  });
}

function buildService() {
  const table = {
    findMany: jest.fn(async ({ where }) => ROWS.filter((r) => matches(r, where))),
    count: jest.fn(async ({ where }) => ROWS.filter((r) => matches(r, where)).length),
    findFirst: jest.fn(async ({ where }) => ROWS.find((r) => matches(r, where)) ?? null),
    findUnique: jest.fn(async ({ where }) => ROWS.find((r) => r.id === where.id) ?? null),
  };
  const STORES = [
    { id: 1, organization_id: 10, name: 'Tienda Centro' },
    { id: 2, organization_id: 10, name: 'Tienda Norte' },
    { id: 5, organization_id: 20, name: 'Tienda Ajena' },
  ];
  const stores = {
    findMany: jest.fn(async ({ where }) =>
      STORES.filter(
        (s) => s.organization_id === where.organization_id && where.id.in.includes(s.id),
      ).map(({ id, name }) => ({ id, name })),
    ),
  };
  const prisma = {
    withoutScope: () => ({ accounting_entry_failures: table, stores }),
  };
  const service = new AccountingEntryFailureService(prisma as any, { add: jest.fn() } as any);
  return { service, table, stores };
}

const asStore = <T>(organization_id: number, store_id: number, fn: () => Promise<T>) =>
  RequestContextService.run(
    { organization_id, store_id, user_id: 99, is_super_admin: false, is_owner: false },
    fn,
  );

describe('AccountingEntryFailureService — aislamiento por tenant (FQ1 TQ1.1)', () => {
  it('la lista de la tienda 1 trae solo sus fallos y los de su organización sin tienda', async () => {
    const { service } = buildService();
    const result = await asStore(10, 1, () => service.listUnresolved(1, 20));
    expect(result.data.map((r: Row) => r.id).sort()).toEqual([1, 3]);
    expect(result.total).toBe(2);
  });

  it('la lista de la tienda 2 no trae los de la tienda 1', async () => {
    const { service } = buildService();
    const result = await asStore(10, 2, () => service.listUnresolved());
    expect(result.data.map((r: Row) => r.id).sort()).toEqual([2, 3]);
  });

  it('la lista de otra organización no trae nada de la organización 10', async () => {
    const { service } = buildService();
    const result = await asStore(20, 5, () => service.listUnresolved());
    expect(result.data.map((r: Row) => r.id)).toEqual([4]);
    expect(result.total).toBe(1);
  });

  it('sin organización en el contexto la lista sale vacía sin consultar', async () => {
    const { service, table } = buildService();
    const result = await RequestContextService.run(
      { is_super_admin: false, is_owner: false },
      () => service.listUnresolved(),
    );
    expect(result).toEqual({ data: [], total: 0, page: 1, limit: 20 });
    expect(table.findMany).not.toHaveBeenCalled();
  });

  it('findOneForCurrentTenant devuelve el fallo propio', async () => {
    const { service } = buildService();
    const failure = await asStore(10, 1, () => service.findOneForCurrentTenant(1));
    expect(failure.id).toBe(1);
  });

  it.each([
    ['de otra tienda', 2],
    ['de otra organización', 4],
    ['inexistente', 999],
  ])('findOneForCurrentTenant de un fallo %s → 404 en español', async (_label, id) => {
    const { service } = buildService();
    const error = await asStore(10, 1, () => service.findOneForCurrentTenant(id)).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.getStatus()).toBe(404);
    expect(error.errorCode).toBe('ACC_ENTRY_FAILURE_NOT_FOUND');
    expect(error.getResponse().message).toMatch(/^No encontramos ese asiento/);
  });

  it('findOne (worker de reintentos, fuera de una petición) conserva la lectura sin tenant', async () => {
    const { service } = buildService();
    const failure = await service.findOne(4);
    expect(failure?.organization_id).toBe(20);
  });

  it('R4 · DT-68: nombres de tienda solo de la organización de la petición', async () => {
    const { service, stores } = buildService();
    const names = await asStore(10, 1, () =>
      service.storeNamesForCurrentTenant([1, 2, 5, 1]),
    );
    expect([...names.entries()]).toEqual([
      [1, 'Tienda Centro'],
      [2, 'Tienda Norte'],
    ]);
    expect(stores.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organization_id: 10, id: { in: [1, 2, 5] } } }),
    );
  });

  it('sin organización o sin tiendas no consulta nombres', async () => {
    const { service, stores } = buildService();
    const empty = await asStore(10, 1, () => service.storeNamesForCurrentTenant([]));
    const no_org = await RequestContextService.run(
      { is_super_admin: false, is_owner: false },
      () => service.storeNamesForCurrentTenant([1]),
    );
    expect(empty.size).toBe(0);
    expect(no_org.size).toBe(0);
    expect(stores.findMany).not.toHaveBeenCalled();
  });
});

/** QUI-1243 — aviso de un asiento omitido dentro de la transacción de quien lo pide. */
describe('AccountingEntryFailureService.recordSkip con transaction', () => {
  const skip = {
    organization_id: 10,
    source_type: 'refund.self_withholding_reversal',
    source_id: 31,
    cause: 'SKIPPED_SELF_WITHHOLDING_REVERSAL_FAILED' as const,
    detail: 'boom',
  };
  const client = (create: jest.Mock) => ({
    accounting_entry_failures: { findFirst: jest.fn().mockResolvedValue(null), create },
  });
  const build = (outside: jest.Mock) =>
    new AccountingEntryFailureService(
      { withoutScope: () => client(outside) } as any,
      { add: jest.fn() } as any,
    );

  it('escribe la fila en la transacción: si se revierte, no queda en la bandeja', async () => {
    const outside = jest.fn();
    const inside = jest.fn().mockResolvedValue({ id: 1 });
    await build(outside).recordSkip(skip, client(inside) as any);
    expect(inside).toHaveBeenCalledTimes(1);
    expect(outside).not.toHaveBeenCalled();
  });

  it('con la transacción abortada lanza; sin transacción nunca lanza', async () => {
    const aborted = jest.fn().mockRejectedValue(new Error('aborted'));
    await expect(
      build(jest.fn()).recordSkip(skip, client(aborted) as any),
    ).rejects.toThrow('aborted');
    await expect(build(aborted).recordSkip(skip)).resolves.toBeUndefined();
  });
});

describe('AccountingEntryFailureService — fila apartada (QUI-1399)', () => {
  const event = {
    organization_id: 10,
    store_id: 1,
    source_type: 'employee_advance.delivered',
    source_id: 3,
    description: 'Entrega de anticipo ADV-1',
    lines: [],
  };
  const build = () => {
    const rows: any[] = [];
    const table = {
      findFirst: jest.fn(async () => rows.find((r) => !r.resolved_at) ?? null),
      create: jest.fn(async ({ data }: any) => {
        rows.push({ id: rows.length + 1, ...data });
        return rows.at(-1);
      }),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(rows.find((r) => r.id === where.id), data),
      ),
      updateMany: jest.fn(),
    };
    const db = { accounting_entry_failures: table };
    const queue = { add: jest.fn() };
    const service = new AccountingEntryFailureService(
      { withoutScope: () => db } as any,
      queue as any,
    );
    return { service, db, table, queue, rows };
  };

  it('si el asiento falla, la misma fila pasa a ser el fallo y se reintenta una vez', async () => {
    const { service, db, queue, rows } = build();
    await service.reserve(event, db as any);
    expect(queue.add).not.toHaveBeenCalled();
    await service.recordFailure(event, new Error('sin cuenta'));
    expect(rows).toHaveLength(1);
    expect(rows[0].error_message).toBe('sin cuenta');
    expect(rows[0].event_payload).not.toHaveProperty('reserved');
    await service.recordFailure(event, new Error('otra vez'));
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('un documento con un asiento por libro busca la fila de su libro', async () => {
    const { service, table } = build();
    const by_book = { ...event, accounting_entity_id: 70, one_per_book: true as const };
    await service.recordFailure(by_book, new Error('sin cuenta'));
    expect(table.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          event_payload: { path: ['accounting_entity_id'], equals: 70 },
        }),
      }),
    );
    await service.recordFailure({ ...event, accounting_entity_id: 70 }, new Error('sin cuenta'));
    expect((table.findFirst.mock.lastCall as any[])[0].where).not.toHaveProperty('event_payload');
  });

  it('al asentar solo cierra la fila apartada, no otros avisos', async () => {
    const { service, table } = build();
    await service.releaseReserved(event);
    expect(table.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        source_id: 3,
        resolved_at: null,
        event_payload: { path: ['reserved'], equals: true },
      }),
      data: { resolved_at: expect.any(Date) },
    });
  });
});

describe('AccountingEntryFailureService.retryFailedSources (QUI-1401)', () => {
  it('encola solo los fallos abiertos de esos documentos, no las omisiones', async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: 7 }, { id: 8 }]);
    const add = jest.fn();
    const service = new AccountingEntryFailureService(
      { withoutScope: () => ({ accounting_entry_failures: { findMany } }) } as any,
      { add } as any,
    );

    await expect(
      service.retryFailedSources(1, 'depreciation.period', [100, 101], 'http:contabilidad/depreciar'),
    ).resolves.toBe(2);

    expect(findMany.mock.calls[0][0].where).toEqual({
      organization_id: 1,
      source_type: 'depreciation.period',
      source_id: { in: [100, 101] },
      resolved_at: null,
      NOT: [
        { error_message: { startsWith: 'SKIPPED_' } },
        { error_message: { startsWith: 'DETECTED_' } },
      ],
    });
    expect(add.mock.calls.map(([, data]) => data.failure_id)).toEqual([7, 8]);
  });

  it('sin documentos no consulta ni encola', async () => {
    const service = new AccountingEntryFailureService({} as any, {} as any);
    await expect(
      service.retryFailedSources(1, 'depreciation.period', [], 'http:contabilidad/depreciar'),
    ).resolves.toBe(0);
  });
});
