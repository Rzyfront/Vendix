import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from 'src/common/errors';
import { CartService } from './cart.service';

/** QUI-1363 — «Permitir sobreventa» en el carrito de la tienda en línea. */
describe('CartService — «Permitir sobreventa» (QUI-1363)', () => {
  const PRODUCT = { id: 5, name: 'Vaso', is_combo: false, track_inventory: true, requires_serial_numbers: false };

  function build(allowOversell: boolean, product: any = PRODUCT) {
    const item = { id: 1, product_id: product.id, quantity: 1, product, product_variant: null, applied_price_tier_id: null };
    const prisma: any = {
      products: { findFirst: jest.fn().mockResolvedValue(product), findUnique: jest.fn().mockResolvedValue(product) },
      product_variants: {
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn().mockResolvedValue({ id: 8, product_id: product.id, track_inventory_override: null }),
      },
      carts: { findFirst: jest.fn().mockResolvedValue({ id: 9 }) },
      cart_items: {
        // Línea ya existente: el camino que valida dos veces.
        findFirst: jest.fn().mockResolvedValue(item),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const validator = {
      resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowOversell }),
      resolveEffectiveTracking: jest.fn((p: any) => p.track_inventory === true),
      validateAvailability: jest.fn().mockResolvedValue({ isAvailable: false, available: 0 }),
    };
    const service: any = new CartService(
      prisma, {} as never, { getSettings: jest.fn().mockResolvedValue({}) } as never, validator as never,
      { resolvePackSizeForSaleUnit: () => 50 } as never, {} as never, {} as never,
      { isProductBlockedNow: jest.fn().mockResolvedValue(false) } as never,
    );
    for (const [method, value] of Object.entries({
      resolveLineSaleUnit: null, resolveSaleUnitForExistingLine: null, calculateFinalPrice: 100,
      clearCartIfExpired: { id: 9 }, updateCartSubtotal: undefined, getCart: { ok: true },
    })) {
      jest.spyOn(service, method).mockReturnValue(value);
    }
    return { service, prisma, validator };
  }

  beforeEach(() => jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10));
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['producto simple', { product_id: 5, quantity: 3 }],
    ['variante', { product_id: 5, product_variant_id: 8, quantity: 3 }],
    ['presentación', { product_id: 5, price_tier_id: 2, quantity: 3 }],
  ])('activa: agrega sin existencias y lee la política una vez (%s)', async (_name, dto) => {
    const { service, prisma, validator } = build(true);
    await expect(service.addItem(dto)).resolves.toEqual({ ok: true });
    expect(prisma.cart_items.update).toHaveBeenCalledTimes(1);
    expect(validator.validateAvailability).not.toHaveBeenCalled();
    expect(validator.resolveInventoryPolicy).toHaveBeenCalledTimes(1);
    expect(validator.resolveInventoryPolicy).toHaveBeenCalledWith(10);
  });

  it('activa: cambia la cantidad sin tope por existencias', async () => {
    const { service, prisma } = build(true);
    await service.updateItem(1, { quantity: 20 });
    expect(prisma.cart_items.update.mock.calls[0][0].data.quantity).toBe(20);
  });

  it('activa: un combo no consulta sus componentes', async () => {
    const { service, prisma } = build(true, { ...PRODUCT, is_combo: true });
    prisma.withoutScope = jest.fn();
    await service.addItem({ product_id: 5, quantity: 1 });
    expect(prisma.withoutScope).not.toHaveBeenCalled();
  });

  it('activa: con número de serie exige existencia, sin hablar del inventario', async () => {
    const { service } = build(true, { ...PRODUCT, requires_serial_numbers: true });
    const error: any = await service.addItem({ product_id: 5, quantity: 1 }).catch((e: unknown) => e);
    expect(error.errorCode).toBe(ErrorCodes.ECOM_PRODUCT_002.code);
    expect(error.message).toBe('Vaso no está disponible en este momento.');
  });

  it('apagada: agregar y cambiar cantidad se rechazan como siempre', async () => {
    const { service, prisma } = build(false);
    const rejected = { errorCode: ErrorCodes.ECOM_CART_003.code };
    await expect(service.addItem({ product_id: 5, quantity: 3 })).rejects.toMatchObject(rejected);
    await expect(service.updateItem(1, { quantity: 20 })).rejects.toMatchObject(rejected);
    expect(prisma.cart_items.update).not.toHaveBeenCalled();
  });
});
