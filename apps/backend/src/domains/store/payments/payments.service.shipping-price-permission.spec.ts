import { PaymentsService } from './payments.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from 'src/common/errors';

const DENIED = {
  errorCode: ErrorCodes.AUTH_PERM_001.code,
  message: 'No tienes permiso para cambiar el precio del envío.',
};

/**
 * Hotfix pos-direccion-cliente (P2).
 *
 * Como cajero en el POS, quiero cobrar un domicilio con la tarifa automática
 * sin pedir permisos extra; y como dueño, quiero que solo quien tenga
 * `store:pos:shipping_price_override` pueda poner a mano el precio del envío.
 */
describe('PaymentsService — permiso del precio de envío a mano (POS)', () => {
  const SENTINEL = new Error('passed-permission-gate');
  const item = {
    item_type: 'custom', product_name: 'Artículo', quantity: 1,
    unit_price: 10000, total_price: 10000,
  };
  const dto = (overrides: Record<string, unknown> = {}) => ({
    currency: 'COP', items: [item], requires_payment: true,
    delivery_type: 'home_delivery', shipping_method_id: 5, shipping_rate_id: 9,
    shipping_cost: 6000, ...overrides,
  });
  const cashier = {
    id: 3, roles: ['cashier'],
    permissions: [{ name: 'store:pos:access', status: 'active' }],
  };
  const admin = {
    id: 1, roles: ['admin'],
    permissions: [
      { name: 'store:pos:access', status: 'active' },
      { name: 'store:pos:shipping_price_override', status: 'active' },
    ],
  };

  let service: any;

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as never);
    service = Object.create(PaymentsService.prototype);
    service.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn(), debug: jest.fn() };
    service.prisma = { products: { findMany: jest.fn().mockResolvedValue([]) } };
    service.validateUserAccess = jest.fn().mockResolvedValue(undefined);
    // Cualquier paso posterior al chequeo de permiso: el test solo mira la puerta.
    service.findPosWalletAttemptReplay = jest.fn().mockRejectedValue(SENTINEL);
  });

  afterEach(() => jest.restoreAllMocks());

  it('cajero sin el permiso: rechaza manual_shipping_price con AUTH_PERM_001', async () => {
    await expect(
      service.processPosPayment(dto({ manual_shipping_price: 3000 }), cashier),
    ).rejects.toMatchObject(DENIED);
    expect(service.findPosWalletAttemptReplay).not.toHaveBeenCalled();
  });

  it('cajero sin el permiso: tampoco puede una tarifa personalizada en $0', async () => {
    await expect(
      service.processPosPayment(
        dto({ shipping_rate_id: undefined, manual_shipping_price: 0, shipping_cost: 0 }),
        cashier,
      ),
    ).rejects.toMatchObject(DENIED);
    expect(service.findPosWalletAttemptReplay).not.toHaveBeenCalled();
  });

  it('cajero sin el permiso: la tarifa automática sigue pasando', async () => {
    await expect(service.processPosPayment(dto(), cashier)).rejects.toBe(SENTINEL);
  });

  it('admin con el permiso: el precio a mano pasa la puerta', async () => {
    await expect(
      service.processPosPayment(dto({ manual_shipping_price: 3000 }), admin),
    ).rejects.toBe(SENTINEL);
  });

  it('permiso inactivo no cuenta', async () => {
    const inactive = {
      ...admin,
      permissions: [{ name: 'store:pos:shipping_price_override', status: 'inactive' }],
    };
    await expect(
      service.processPosPayment(dto({ manual_shipping_price: 3000 }), inactive),
    ).rejects.toMatchObject(DENIED);
  });

  it('super_admin pasa sin el permiso explícito', async () => {
    await expect(
      service.processPosPayment(dto({ manual_shipping_price: 3000 }), { id: 9, roles: ['super_admin'] }),
    ).rejects.toBe(SENTINEL);
  });
});
