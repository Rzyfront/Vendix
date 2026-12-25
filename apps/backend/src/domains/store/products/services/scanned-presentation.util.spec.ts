import { seedPermissionsAndRoles } from '../../../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../../../testing/fake-seed-client';
import {
  resolvePresentationPrice,
  resolveScannedPresentations,
} from './scanned-presentation.util';
import { resolveTierSnapshotsForItems } from './tier-snapshot.util';

/**
 * Como cajero, quiero vender la caja que leí con el lector a su precio, para no
 * pedirle a nadie el permiso de las listas de precios.
 *
 * Los permisos son los del rol Cajero que entrega la semilla real.
 */
const BOX = 5;
const WHOLESALE = 6;
const BOX_CODE = '7700000000066';

const tiers = [
  {
    id: BOX, name: 'Caja x6', kind: 'sale_unit', is_active: true, is_package_unit: true,
    units_per_package: 6, discount_percentage: 0, adjustment_type: 'percent_discount',
    adjustment_value: null, amount_scope: 'per_unit',
  },
  {
    id: WHOLESALE, name: 'Mayorista', kind: 'customer', is_active: true, is_package_unit: false,
    units_per_package: null, discount_percentage: 10, adjustment_type: 'percent_discount',
    adjustment_value: null, amount_scope: 'per_unit',
  },
];
let overrides: any[];
let assignments: any[];

const client = () =>
  ({
    price_tiers: {
      findMany: jest.fn(async ({ where }: any) =>
        tiers.filter((t) => where.id.in.includes(t.id) && (where.is_active == null || t.is_active)),
      ),
    },
    product_price_tier_assignments: { findMany: jest.fn(async () => assignments) },
    product_price_tier_overrides: { findMany: jest.fn(async () => overrides) },
  }) as any;

describe('una caja leída con su código, vendida por el Cajero', () => {
  let cashier: any;

  beforeAll(async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as any);
    cashier = { permissions: [...fake.permissionNamesOf('cashier')], is_owner: false, is_super_admin: false };
  });

  beforeEach(() => {
    overrides = [
      { product_id: 1, price_tier_id: BOX, variant_id: null, override_price: 30000, override_units_per_package: null },
    ];
    assignments = [
      { product_id: 1, price_tier_id: BOX, barcode: BOX_CODE },
      { product_id: 1, price_tier_id: WHOLESALE, barcode: null },
      { product_id: 2, price_tier_id: BOX, barcode: '7700000000099' },
    ];
  });

  const line = (extra: Record<string, unknown> = {}) => ({
    product_id: 1, quantity: 1, applied_price_tier_id: BOX, ...extra,
  });
  const sell = (item: any, saved?: any[]) =>
    resolveTierSnapshotsForItems(
      client(), [item], cashier, saved ? async () => saved : undefined,
    );
  const denied = { errorCode: 'PRICING_TIER_PERMISSION_DENIED' };

  it('el rol sigue sin permiso para ver ni elegir listas', () => {
    expect(cashier.permissions).toContain('store:pos:access');
    expect(cashier.permissions).not.toContain('store:price-tiers:read');
    expect(cashier.permissions).not.toContain('store:products:apply_pricing_tier');
  });

  it('con el código de la caja: $30.000 y 6 unidades de inventario', async () => {
    const [snapshot] = await sell(line({ scanned_barcode: BOX_CODE, quantity: 2 }));
    expect(snapshot).toMatchObject({ tier_id: BOX, override_price: 30000, stock_units_consumed: 12, scanned: true });
    expect(resolvePresentationPrice({ base_price: 6000 }, null, snapshot!)).toBe(30000);
  });

  it('la unidad suelta no consulta listas ni pide permiso', async () => {
    const db = client();
    const result = await resolveTierSnapshotsForItems(db, [{ product_id: 1, quantity: 1 }], cashier);
    expect(result).toEqual([null]);
    expect(db.price_tiers.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ['sin código', {}],
    ['con el código de la caja de otro producto', { scanned_barcode: '7700000000099' }],
    ['con un código inventado', { scanned_barcode: '123' }],
    ['la lista Mayorista con el código de la caja', { applied_price_tier_id: WHOLESALE, scanned_barcode: BOX_CODE }],
    ['la lista Mayorista con el código vacío', { applied_price_tier_id: WHOLESALE, scanned_barcode: ' ' }],
  ])('elegir una lista sigue pidiendo el permiso: %s', async (_name, extra) => {
    await expect(sell(line(extra))).rejects.toMatchObject(denied);
  });

  it('una caja ya guardada en la orden se conserva; una lista de cliente guardada, no', async () => {
    const saved = [
      { product_id: 1, product_variant_id: null, applied_price_tier_id: BOX },
      { product_id: 1, product_variant_id: null, applied_price_tier_id: WHOLESALE },
    ];
    expect((await sell(line(), saved))[0]).toMatchObject({ tier_id: BOX, scanned: false, without_permission: true });
    await expect(sell(line({ applied_price_tier_id: WHOLESALE }), saved)).rejects.toMatchObject(denied);
    await expect(sell(line({ product_variant_id: 9 }), saved)).rejects.toMatchObject(denied);
  });

  it('variantes: vale el precio de caja de esa variante, y si no tiene, el del producto', async () => {
    overrides.push({ product_id: 1, price_tier_id: BOX, variant_id: 8, override_price: 33000, override_units_per_package: 6 });
    const price = async (variantId: number) => {
      const [snapshot] = await sell(line({ scanned_barcode: BOX_CODE, product_variant_id: variantId }));
      return resolvePresentationPrice({ base_price: 6000 }, { id: variantId, price_override: 7000 }, snapshot!);
    };
    expect(await price(8)).toBe(33000);
    expect(await price(9)).toBe(30000);
  });

  it('el lector recibe la caja leída y ninguna otra lista', async () => {
    const db = client();
    const products = [{ id: 1, product_price_tier_assignments: assignments.filter((row) => row.product_id === 1) }];
    const read = (await resolveScannedPresentations(db, products, BOX_CODE)).get(1);
    expect(read).toMatchObject({
      barcode: BOX_CODE,
      tier: { id: BOX, units_per_package: 6 },
      overrides: [{ price_tier_id: BOX, override_price: 30000 }],
    });
    expect(db.price_tiers.findMany.mock.calls[0][0].where.id.in).toEqual([BOX]);
    expect((await resolveScannedPresentations(db, products, 'otro')).size).toBe(0);
  });

  it('una caja desactivada no llega al lector', async () => {
    const db = client();
    db.price_tiers.findMany = jest.fn().mockResolvedValue([]);
    const products = [{ id: 1, product_price_tier_assignments: assignments }];
    expect((await resolveScannedPresentations(db, products, BOX_CODE)).size).toBe(0);
  });
});
