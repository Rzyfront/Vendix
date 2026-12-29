import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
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
    const client = { stores, stock_transfer_events: { findFirst: jest.fn() } };
    const service = new AutoEntryService(
      { withoutScope: () => client } as any,
      {} as any,
      scope as any,
      gate as any,
      failures as any,
    );
    const accounts = jest
      .spyOn(service as any, 'resolveAccountLine')
      .mockResolvedValue({ account_code: '9' });
    const post = jest.spyOn(service, 'postAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, client, failures, gate, scope, accounts, post };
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

  describe('la fecha de la pérdida', () => {
    // 31 de enero a las 11 p. m. en Colombia: en hora universal ya es febrero.
    const declared = new Date('2026-02-01T04:00:00Z');
    const day = new Date('2026-01-31T00:00:00Z');
    const dates = (post: jest.SpyInstance) => post.mock.calls.map(([event]) => event.entry_date);
    const closed = async (event: any) => {
      if (event.entry_date) throw new VendixHttpException(ErrorCodes.FISCAL_PERIOD_CLOSED, 'cerrado');
      return { id: 1 } as any;
    };
    afterEach(() => jest.useRealTimers());

    it('viaja en el pendiente aunque el asiento falle ya con sus líneas, y el reintento la conserva', async () => {
      jest.useFakeTimers({ now: declared, doNotFake: ['nextTick', 'setImmediate'] });
      const { service, failures, post } = build();
      post.mockRejectedValueOnce(new Error('base caída'));
      await expect(book(service)).rejects.toThrow('base caída');
      const [payload] = failures.recordFailure.mock.calls[0];
      expect(payload.lines).toHaveLength(2);
      expect(isTransferLossToRebuild(payload)).toBe(false);

      jest.setSystemTime(new Date('2026-02-05T15:00:00Z'));
      await service.postRetriedEntry(payload);
      expect(dates(post)).toEqual([day, day]);
    });

    it('si el mes ya se cerró, el pendiente con líneas entra con la fecha del reintento', async () => {
      const { service, post } = build();
      post.mockImplementation(closed);
      await expect(
        service.postRetriedEntry({
          source_type: 'stock_transfer.lost', source_id: 30, organization_id: 1, store_id: 2,
          description: 'x', lines: [], entry_date: day,
        }),
      ).resolves.toEqual({ id: 1 });
      expect(dates(post)).toEqual([day, undefined]);
    });

    it.each([
      ['en una sola tienda', false, 'sender', [day, undefined]],
      ['entre tiendas con contabilidad propia', true, 'receiver', [day, undefined, day, undefined]],
    ])('el pendiente sin líneas se arma con su día o, con el mes cerrado, con el de hoy: %s', async (_name, crosses, loss_bearer, expected) => {
      const { service, scope, post, failures, client } = build();
      scope.isIntercompanyTransfer.mockResolvedValue(crosses);
      jest.spyOn(service as any, 'linkIntercompanyTransfer').mockResolvedValue({});
      jest.spyOn(service as any, 'intercompanyLines').mockResolvedValue([]);
      jest.spyOn(service as any, 'transferLossCost').mockResolvedValue(500);
      client.stock_transfer_events.findFirst.mockResolvedValue({
        id: 30, event_type: 'lost', loss_bearer, created_at: declared,
        stock_transfers: {
          id: 7, transfer_number: 'TR-7', from_location: { store_id: 2 }, to_location: { store_id: 4 },
        },
      });
      post.mockImplementation(closed);
      await service.retryTransferLoss({ source_id: 30, organization_id: 1 } as any);
      expect(dates(post)).toEqual(expected);
      expect(failures.recordFailure).not.toHaveBeenCalled();
    });
  });

  it('con la contabilidad apagada no deja un pendiente que nunca se podría cerrar', async () => {
    const { service, failures, gate, scope } = build();
    scope.isIntercompanyTransfer.mockRejectedValue(new Error('base caída'));
    gate.isSubflowEnabled.mockResolvedValue(false);
    await expect(book(service, { loss_bearer: 'receiver' })).rejects.toThrow('base caída');
    expect(failures.recordFailure).not.toHaveBeenCalled();
  });
});
