import { LocationsService } from './locations.service';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

describe('LocationsService.getDefaultLocation', () => {
  it('prioriza is_default y luego id en todos los fallbacks, sin depender del orden físico', async () => {
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 18 });
    const prisma = {
      inventory_locations: { findFirst },
      stores: {
        findUnique: jest.fn().mockResolvedValue({ organization_id: 3 }),
      },
    };
    const service = new LocationsService(
      prisma as unknown as StorePrismaService,
    );

    await expect(service.getDefaultLocation(7)).resolves.toEqual({ id: 18 });
    expect(findFirst).toHaveBeenCalledTimes(4);
    for (const [query] of findFirst.mock.calls) {
      expect(query.orderBy).toEqual([{ is_default: 'desc' }, { id: 'asc' }]);
    }
    expect(findFirst.mock.calls[0][0].where).toMatchObject({
      store_id: 7,
      type: 'warehouse',
    });
    expect(findFirst.mock.calls[2][0].where).toMatchObject({
      organization_id: 3,
      store_id: null,
      type: 'warehouse',
    });
  });
});

describe('LocationsService.create · transacción (u6-07)', () => {
  const client = () => ({
    addresses: { create: jest.fn().mockResolvedValue({ id: 5 }) },
    inventory_locations: { create: jest.fn().mockResolvedValue({ id: 9 }) },
  });
  const dto = {
    name: 'Norte',
    code: 'N1',
    address: { address_line_1: 'Calle 1', city: 'Cali' },
  };
  const inStore = <T>(fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      {
        organization_id: 3,
        store_id: 7,
        is_super_admin: false,
        is_owner: true,
      },
      fn,
    );

  it('sin transacción abre la suya, como siempre', async () => {
    const own = client();
    const $transaction = jest.fn((work: (tx: unknown) => unknown) => work(own));
    const service = new LocationsService({
      $transaction,
    } as unknown as StorePrismaService);

    await expect(inStore(() => service.create(dto as never))).resolves.toEqual({
      id: 9,
    });
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(own.addresses.create).toHaveBeenCalledTimes(1);
    expect(own.inventory_locations.create).toHaveBeenCalledTimes(1);
  });

  it('con la del que llama escribe la bodega y su dirección en ella y no abre otra', async () => {
    const caller = client();
    const $transaction = jest.fn();
    const service = new LocationsService({
      $transaction,
    } as unknown as StorePrismaService);

    await expect(
      inStore(() => service.create(dto as never, { tx: caller as never })),
    ).resolves.toEqual({ id: 9 });
    expect($transaction).not.toHaveBeenCalled();
    expect(caller.addresses.create).toHaveBeenCalledTimes(1);
    expect(caller.inventory_locations.create).toHaveBeenCalledTimes(1);
  });
});
