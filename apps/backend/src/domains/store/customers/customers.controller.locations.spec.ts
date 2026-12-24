import { ErrorCodes, VendixHttpException } from '@common/errors';
import { CustomersController } from './customers.controller';

/** QUI-1281 — nueva ubicación de un cliente de la tienda. */
describe('CustomersController · ubicaciones (QUI-1281)', () => {
  const dto = { address_line_1: 'Calle 1', city: 'Cali' };
  const build = () => {
    const assertStoreCustomer = jest.fn(async (storeId: number, id: number) => {
      if (storeId !== 7 || id !== 5) throw new VendixHttpException(ErrorCodes.CUST_FIND_001);
    });
    const addCustomerLocation = jest.fn().mockResolvedValue({ address: { id: 1 }, created: true });
    const response = { success: jest.fn((data) => ({ data })) };
    const none = {} as never;
    const controller = new CustomersController(
      { assertStoreCustomer } as never, none, none, response as never,
      { addCustomerLocation } as never, none,
    );
    const add = (store_id: number, id: number) =>
      controller.addLocation({ user: { store_id } } as never, id, dto as never);
    return { addCustomerLocation, add };
  };

  it('agrega la ubicación a un cliente de la tienda', async () => {
    const { addCustomerLocation, add } = build();
    await expect(add(7, 5)).resolves.toMatchObject({ data: { created: true } });
    expect(addCustomerLocation).toHaveBeenCalledWith(5, dto);
  });

  it('un cliente que no está en la tienda responde 404 y no guarda nada', async () => {
    const { addCustomerLocation, add } = build();
    await expect(add(7, 6)).rejects.toMatchObject({ status: 404 });
    expect(addCustomerLocation).not.toHaveBeenCalled();
  });
});
