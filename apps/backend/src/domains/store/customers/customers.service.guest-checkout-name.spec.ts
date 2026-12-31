import { CustomersService } from './customers.service';

/** QUI-1543: la compra pide un solo nombre; el apellido no se inventa. */
describe('CustomersService.resolveGuestCustomerForCheckout — nombre', () => {
  const save = async (guest: { first_name: string; last_name?: string }) => {
    const create = jest.fn(async ({ data }: any) => ({ id: 7, ...data }));
    const prisma = {
      stores: { findUnique: jest.fn().mockResolvedValue({ id: 5, organization_id: 3 }) },
      users: { findFirst: jest.fn().mockResolvedValue(null) },
      roles: { findFirst: jest.fn().mockResolvedValue({ id: 2 }) },
    };
    const service = new CustomersService(prisma as never, { emit: jest.fn() } as never);
    const internals = service as any;
    jest.spyOn(internals, 'generateUnreachablePassword').mockResolvedValue('x');
    jest.spyOn(internals, 'generateUniqueUsername').mockResolvedValue('maria');
    jest
      .spyOn(internals, 'createWithTrigger')
      .mockImplementation(async (_store: any, _email: any, run: any) => run({ users: { create } }));
    await service.resolveGuestCustomerForCheckout(5, { ...guest, email: 'maria@example.com' });
    return create.mock.calls[0][0].data;
  };

  it('sin apellido lo deja vacío, no «Invitado»', async () => {
    expect(await save({ first_name: 'María López' })).toMatchObject({ first_name: 'María López', last_name: '' });
  });

  it('con apellido (factura a su nombre) lo guarda', async () => {
    expect(await save({ first_name: 'María', last_name: 'López' })).toMatchObject({ last_name: 'López' });
  });
});
