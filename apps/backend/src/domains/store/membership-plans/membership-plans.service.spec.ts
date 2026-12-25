import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { TaxFiscalType } from '../taxes/dto';
import { MembershipPlansService } from './membership-plans.service';

const STORE = 1;

function setup(plan: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    id: 3,
    store_id: STORE,
    code: 'M',
    name: 'Mensual',
    price: 100000,
    product_id: null,
    features: null,
    tax_category_id: null,
    tax_is_inclusive: false,
    ...plan,
  };
  const membership_plans = {
    findFirst: jest.fn(async ({ where }) => (where.code ? null : { ...row })),
    findMany: jest.fn(async () => [{ ...row }]),
    count: jest.fn(async () => 1),
    create: jest.fn(async ({ data }) => ({ id: 3, ...data })),
    updateMany: jest.fn(async ({ data }) => Object.assign(row, data)),
  };
  const prisma = {
    withoutScope: () => ({
      membership_plans,
      tax_categories: {
        findFirst: jest.fn(async ({ where }) => ({ is_inclusive: where.id === 8, tax_rates: [] })),
      },
      product_tax_assignments: {
        findMany: jest.fn(async () => [{ tax_categories: { id: 9, name: 'IVA 5%' } }]),
      },
    }),
  };
  const shippingTax = {
    assertCategoryAssignable: jest.fn(async () => undefined),
    issuerContext: jest.fn(async () => ({ organization_id: 1 })),
    taxRowsForCategory: jest.fn(async (_client, { tax_is_inclusive }) => [
      {
        tax_rate_id: 5,
        name: 'IVA 19%',
        rate: 0.19,
        tax_type: TaxFiscalType.IVA,
        is_inclusive: tax_is_inclusive,
      },
    ]),
  };
  return {
    service: new MembershipPlansService(prisma as never, shippingTax as never),
    membership_plans,
    shippingTax,
  };
}

describe('MembershipPlansService · impuesto opcional', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('sin impuesto: guarda y lee como siempre, sin consultar impuestos', async () => {
    const t = setup();
    await t.service.create({ code: 'M', name: 'Mensual', price: 100000 });
    expect(t.membership_plans.create.mock.calls[0][0].data).toMatchObject({
      tax_category_id: null,
      tax_is_inclusive: false,
    });
    await t.service.update(3, { price: 110000 });
    const { data } = t.membership_plans.updateMany.mock.calls[0][0];
    expect(Object.keys(data)).toEqual(['price']);
    const { data: plans } = await t.service.findAll({});
    expect(plans[0]).not.toHaveProperty('tax_breakdown');
    expect(await t.service.chargeFor({ price: 1 })).toBeNull();
    expect(t.shippingTax.assertCategoryAssignable).not.toHaveBeenCalled();
    expect(t.shippingTax.taxRowsForCategory).not.toHaveBeenCalled();
  });

  it.each([
    [7, undefined, false],
    [8, undefined, true],
    [8, false, false],
  ])('impuesto %s con modo %s: queda incluido = %s', async (id, asked, expected) => {
    const t = setup();
    await t.service.create({
      code: 'M',
      name: 'Mensual',
      tax_category_id: id,
      tax_is_inclusive: asked,
    });
    expect(t.shippingTax.assertCategoryAssignable).toHaveBeenCalledWith(id, 'membership_plan');
    expect(t.membership_plans.create.mock.calls[0][0].data).toMatchObject({
      tax_category_id: id,
      tax_is_inclusive: expected,
    });
  });

  it('un impuesto que no se puede usar no se guarda', async () => {
    const t = setup();
    t.shippingTax.assertCategoryAssignable.mockRejectedValue(
      new VendixHttpException(ErrorCodes.CAT_FIND_001),
    );
    await expect(t.service.update(3, { tax_category_id: 99 })).rejects.toMatchObject({
      status: 404,
    });
    expect(t.membership_plans.updateMany).not.toHaveBeenCalled();
  });

  it('editar otra cosa no revalida ni cambia el impuesto que ya tenía', async () => {
    const t = setup({ tax_category_id: 7, tax_is_inclusive: true });
    await t.service.update(3, { name: 'Mes', tax_category_id: 7 });
    expect(t.shippingTax.assertCategoryAssignable).not.toHaveBeenCalled();
    expect(t.membership_plans.updateMany.mock.calls[0][0].data).not.toHaveProperty(
      'tax_is_inclusive',
    );
  });

  it('se puede quitar', async () => {
    const t = setup({ tax_category_id: 7 });
    const saved = await t.service.update(3, { tax_category_id: null });
    expect(saved.tax_category_id).toBeNull();
    expect(saved).not.toHaveProperty('tax_breakdown');
  });

  it('la lectura trae precio + impuesto = total y los impuestos del servicio', async () => {
    const plan = await setup({ tax_category_id: 7, product_id: 4 }).service.findOne(3);
    expect(plan).toMatchObject({
      tax_breakdown: { base: 100000, tax: 19000, total: 119000, name: 'IVA 19%' },
      product_taxes: [{ id: 9, name: 'IVA 5%' }],
    });
  });

  it('una lista lee la tienda una vez y cada impuesto una vez', async () => {
    const t = setup();
    const plans = await t.service.withTax([
      { price: 100000, tax_category_id: 7 },
      { price: 200000, tax_category_id: 7 },
      { price: 50000 },
      { price: 119000, tax_category_id: 7, tax_is_inclusive: true },
    ]);
    expect(plans.map((plan) => plan.tax_breakdown?.total)).toEqual([
      119000, 238000, undefined, 119000,
    ]);
    expect(t.shippingTax.issuerContext).toHaveBeenCalledTimes(1);
    expect(t.shippingTax.taxRowsForCategory).toHaveBeenCalledTimes(2);
    for (const [, args] of t.shippingTax.taxRowsForCategory.mock.calls)
      expect(args).toMatchObject({ store_id: STORE, issuer: { organization_id: 1 } });
  });

  it('si la tienda ya no puede cobrarlo, se cobra solo el precio', async () => {
    const t = setup({ tax_category_id: 7 });
    t.shippingTax.taxRowsForCategory.mockResolvedValue([]);
    expect(await t.service.chargeFor({ price: 100000, tax_category_id: 7 })).toBeNull();
  });
});
