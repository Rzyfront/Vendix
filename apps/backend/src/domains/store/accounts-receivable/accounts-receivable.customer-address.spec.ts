import { AccountsReceivableService } from './accounts-receivable.service';
import { ArCollectionService } from './services/ar-collection.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { matchesWhere } from '../../../testing/prisma-where-matcher';

/** QUI-1281 — dirección del cliente en cartera. */
describe('Cartera · dirección del cliente (QUI-1281)', () => {
  const address = (store_id: number | null, city: string, phone_number: string) => ({
    store_id, city, phone_number, address_line1: 'Cl 1 # 2', address_line2: null, state_province: null,
  });
  const other = address(8, 'Cali', '602');
  const own = address(7, 'Bogotá', '601');
  const shared = address(null, 'Tunja', '608');

  const build = (addresses: unknown[]) => {
    const row = (customer: any) => ({
      id: 1, customer_id: 5, balance: 10, days_overdue: 3,
      customer: {
        id: 5, first_name: 'Ana', last_name: 'Díaz', legal_name: null, email: null, phone: null,
        addresses: addresses
          .filter((a) => matchesWhere(a, customer.select.addresses.where))
          .slice(0, customer.select.addresses.take),
      },
    });
    const prisma = {
      accounts_receivable: {
        findMany: jest.fn(async ({ include, select }: any) => [row((include ?? select).customer)]),
        findFirst: jest.fn(async ({ include }: any) => row(include.customer)),
        count: jest.fn(async () => 1),
      },
    };
    return {
      ar: new AccountsReceivableService(prisma as any, {} as any, {} as any, {} as any),
      collection: new ArCollectionService(prisma as any),
    };
  };
  const reads: [string, (s: ReturnType<typeof build>) => Promise<any>][] = [
    ['lista', async (s) => (await s.ar.findAll({} as any)).data[0].customer],
    ['detalle', async (s) => (await s.ar.findOne(1)).customer],
    ['próximos a vencer', async (s) => (await s.collection.getUpcomingDue())[0].customer],
    ['vencidos por cliente', async (s) => (await s.collection.getOverdueByCustomer())[0].customer],
  ];
  const read = (run: (s: ReturnType<typeof build>) => Promise<any>, addresses: unknown[]) =>
    RequestContextService.run(
      { user_id: 11, organization_id: 3, store_id: 7, is_super_admin: false, is_owner: false },
      () => run(build(addresses)),
    );

  it.each(reads)('%s: usa la de la tienda o la que no tiene tienda', async (_name, run) => {
    expect(await read(run, [other, own])).toMatchObject({ address: { city: 'Bogotá' }, phone: '601' });
    expect(await read(run, [other, shared])).toMatchObject({ address: { city: 'Tunja' }, phone: '608' });
  });

  it.each(reads)('%s: sin dirección disponible queda vacía', async (_name, run) => {
    expect(await read(run, [other])).toMatchObject({ address: null, phone: null });
  });
});
