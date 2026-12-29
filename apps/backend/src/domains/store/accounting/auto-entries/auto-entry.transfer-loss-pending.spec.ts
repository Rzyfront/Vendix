import { AutoEntryService, isTransferLossToRebuild } from './auto-entry.service';

/**
 * Como contador, quiero que una pérdida de traslado que no se pudo registrar
 * quede en «Asientos pendientes», para reintentarla en vez de perderla.
 */
describe('AutoEntryService · pérdida de un traslado que falla antes del asiento', () => {
  const build = () => {
    const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
    const gate = { isSubflowEnabled: jest.fn().mockResolvedValue(true) };
    const scope = {
      getFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
      isIntercompanyTransfer: jest.fn().mockResolvedValue(false),
    };
    const stores = { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Bogota' }) };
    const service = new AutoEntryService(
      { withoutScope: () => ({ stores }) } as any,
      {} as any,
      scope as any,
      gate as any,
      failures as any,
    );
    const accounts = jest
      .spyOn(service as any, 'resolveAccountLine')
      .mockResolvedValue({ account_code: '9' });
    const post = jest.spyOn(service, 'postAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, failures, gate, scope, accounts, post };
  };
  const book = (service: AutoEntryService, over = {}) =>
    service.onStockTransferLossBooked({
      event_id: 30,
      kind: 'lost',
      loss_bearer: 'sender',
      amount: 500,
      transfer_id: 7,
      transfer_number: 'TR-7',
      organization_id: 1,
      from_store_id: 2,
      to_store_id: 4,
      ...over,
    });

  it('si no se leen las cuentas, queda un solo pendiente que el reintento arma de nuevo', async () => {
    const { service, failures, accounts, post } = build();
    accounts.mockRejectedValue(new Error('base caída'));
    await expect(book(service)).rejects.toThrow('base caída');
    expect(post).not.toHaveBeenCalled();
    expect(failures.recordFailure).toHaveBeenCalledTimes(1);
    const [payload] = failures.recordFailure.mock.calls[0];
    expect(payload).toMatchObject({
      source_type: 'stock_transfer.lost',
      source_id: 30,
      store_id: 2,
      document_number: 'TR-7',
    });
    expect(isTransferLossToRebuild(payload)).toBe(true);
  });

  it('si no se sabe si la tienda lleva contabilidad, también queda pendiente', async () => {
    const { service, failures, gate } = build();
    gate.isSubflowEnabled.mockRejectedValue(new Error('base caída'));
    await expect(book(service)).rejects.toThrow('base caída');
    expect(failures.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('si falla el asiento mismo, no duplica el pendiente que ya quedó', async () => {
    const { service, failures, post } = build();
    post.mockRejectedValue(new Error('periodo cerrado'));
    await expect(book(service)).rejects.toThrow('periodo cerrado');
    expect(failures.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('entre tiendas con contabilidad propia, queda un pendiente por tienda y ninguno más', async () => {
    const { service, failures, scope, post } = build();
    scope.isIntercompanyTransfer.mockResolvedValue(true);
    post.mockImplementation(async () => {
      throw new Error('periodo cerrado');
    });
    await expect(book(service, { loss_bearer: 'receiver' })).rejects.toThrow('periodo cerrado');
    expect(failures.recordFailure.mock.calls.map(([event]) => event.store_id)).toEqual([2, 4]);
  });

  it.each([
    ['la asume quien envía y solo lleva contabilidad quien recibe', 'sender', 4, 0],
    ['la asume quien envía y lleva contabilidad', 'sender', 2, 1],
  ])('sin cruzar de tienda, %s', async (_name, loss_bearer, with_books, pending) => {
    const { service, failures, gate, scope } = build();
    // La primera lectura falla un momento; al decidir el pendiente ya se puede leer.
    scope.getFiscalScope.mockRejectedValueOnce(new Error('base caída'));
    gate.isSubflowEnabled.mockImplementation(async (_org: number, store: number) => store === with_books);
    await expect(book(service, { loss_bearer })).rejects.toThrow('base caída');
    expect(failures.recordFailure).toHaveBeenCalledTimes(pending);
  });

  it.each([
    ['en una sola tienda', false, 'sender', 1],
    ['entre tiendas con contabilidad propia', true, 'receiver', 2],
  ])('el reintento de otro mes conserva el día en que se declaró, %s', async (_name, crosses, loss_bearer, entries) => {
    const { service, scope, post } = build();
    scope.isIntercompanyTransfer.mockResolvedValue(crosses);
    post.mockImplementation(async () => {
      throw new Error('fin');
    });
    // 31 de enero a las 11 p. m. en Colombia: en hora universal ya es febrero.
    await expect(
      book(service, { loss_bearer, occurred_at: new Date('2026-02-01T04:00:00Z') }),
    ).rejects.toThrow('fin');
    expect(post.mock.calls.map(([event]) => (event as any).entry_date)).toEqual(
      Array(entries).fill(new Date('2026-01-31T00:00:00Z')),
    );
  });

  it('con la contabilidad apagada no deja un pendiente que nunca se podría cerrar', async () => {
    const { service, failures, gate, scope } = build();
    scope.isIntercompanyTransfer.mockRejectedValue(new Error('base caída'));
    gate.isSubflowEnabled.mockResolvedValue(false);
    await expect(book(service, { loss_bearer: 'receiver' })).rejects.toThrow('base caída');
    expect(failures.recordFailure).not.toHaveBeenCalled();
  });
});
