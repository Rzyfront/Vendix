import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from 'src/common/errors';
import { CartService } from './cart.service';

/**
 * QUI-432 — adding a combo to the online cart is limited by the products it
 * includes (outside restaurants); everything else keeps today's check.
 */
describe('CartService — combo stock (QUI-432)', () => {
  const COMBO = { id: 100, name: 'Combo licuadora', is_combo: true, track_inventory: false };
  let stockValidator: { resolveEffectiveTracking: jest.Mock; validateAvailability: jest.Mock };
  let storeSpy: jest.SpyInstance;

  function build(opts: { industries?: string[]; licuadoraStock: number }) {
    const raw = {
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: opts.industries ?? ['retail'] }) },
      products: { findMany: jest.fn().mockResolvedValue([{ id: COMBO.id }]) },
      recipes: {
        findMany: jest.fn().mockResolvedValue([
          {
            product_id: COMBO.id,
            yield_quantity: 1,
            waste_percent: 0,
            items: [
              {
                component_product_id: 2,
                quantity: 1,
                waste_percent: 0,
                waste_mode: 'percent',
                waste_absolute: 0,
                component_product: { id: 2, name: 'Licuadora', track_inventory: true, is_batch_produced: false },
              },
            ],
          },
        ]),
      },
      stock_levels: {
        findMany: jest.fn().mockResolvedValue([{ product_id: 2, quantity_available: opts.licuadoraStock }]),
      },
    };
    stockValidator = {
      resolveEffectiveTracking: jest.fn((p: any) => p.track_inventory === true),
      validateAvailability: jest.fn().mockResolvedValue({ isAvailable: true, available: 99 }),
    };
    const prisma = { withoutScope: jest.fn().mockReturnValue(raw) };
    const service = new CartService(
      prisma as any, {} as any, {} as any, stockValidator as any,
      {} as any, {} as any, {} as any, {} as any,
    );
    return (product: any, units: number) =>
      (service as any).validateStock(product, null, units) as Promise<void>;
  }

  beforeEach(() => {
    storeSpy = jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
  });
  afterEach(() => storeSpy.mockRestore());

  it('lets the customer add as many combos as the included products allow', async () => {
    const validate = build({ licuadoraStock: 2 });
    await expect(validate(COMBO, 2)).resolves.toBeUndefined();
  });

  it('rejects a sold-out combo naming the missing product', async () => {
    const validate = build({ licuadoraStock: 0 });
    await expect(validate(COMBO, 1)).rejects.toMatchObject({
      errorCode: ErrorCodes.ECOM_CART_003.code,
      message: expect.stringContaining('Licuadora'),
    });
  });

  it('rejects more combos than available', async () => {
    const validate = build({ licuadoraStock: 2 });
    await expect(validate(COMBO, 3)).rejects.toMatchObject({
      errorCode: ErrorCodes.ECOM_CART_003.code,
    });
  });

  it('restaurant combos keep today’s behavior (untracked, always allowed)', async () => {
    const validate = build({ industries: ['restaurant'], licuadoraStock: 0 });
    await expect(validate(COMBO, 5)).resolves.toBeUndefined();
    expect(stockValidator.validateAvailability).not.toHaveBeenCalled();
  });

  it('a regular product keeps its own stock check', async () => {
    const validate = build({ licuadoraStock: 0 });
    stockValidator.validateAvailability.mockResolvedValueOnce({ isAvailable: false, available: 0 });
    await expect(
      validate({ id: 5, name: 'Vaso', is_combo: false, track_inventory: true }, 1),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.ECOM_CART_003.code });
    expect(stockValidator.validateAvailability).toHaveBeenCalledWith(5, undefined, 1);
  });
});
