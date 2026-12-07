import { RequestContextService } from '@common/context/request-context.service';
import { TaxesService } from './taxes.service';
import { TaxFiscalType, TaxType } from './dto';
import {
  resolveCatalogInclusiveDefault,
  resolveIsInclusive,
} from '../products/dto/bulk-edit-products.dto';

/**
 * QUI-1106 (FQ5) — differential test for the acceptance criterion
 * «el IVA "incluido" no cambia el precio cobrado en el POS».
 *
 * Walks the real chain the POS uses, without a database:
 *   1. `TaxesService.create/update` persists «Incluido» on the category and its rate.
 *   2. Product creation derives the assignment flag from the catalog
 *      (`resolveCatalogInclusiveDefault` + `resolveIsInclusive`, the same helpers
 *      `products.service.ts` uses).
 *   3. `TaxesService.calculateProductTaxes` is what `PaymentsService` calls to
 *      price a POS line (`payments.service.ts`, `catalogTaxInfo`).
 *
 * Figures are computed by hand, never derived from the SUT.
 */
describe('QUI-1106 · IVA «Incluido» y precio cobrado en el POS (diferencial)', () => {
  let prisma: any;
  let service: TaxesService;

  beforeEach(() => {
    prisma = {
      withoutScope: () => prisma,
      tax_categories: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest
          .fn()
          .mockImplementation(async ({ data }) => ({ id: 1, ...data })),
        update: jest
          .fn()
          .mockImplementation(async ({ data }) => ({ id: 7, ...data })),
      },
      tax_rates: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const fiscalScope: any = {
      requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
    };
    service = new TaxesService(prisma, fiscalScope);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  /** In-memory `product_tax_assignments.findMany` with the shape the POS reads. */
  const posClient = (row: {
    assignmentInclusive: boolean | null;
    rateInclusive: boolean | null;
  }) => ({
    product_tax_assignments: {
      findMany: jest.fn().mockResolvedValue([
        {
          is_inclusive: row.assignmentInclusive,
          tax_categories: {
            tax_type: 'iva',
            tax_rates: [
              {
                id: 11,
                name: 'IVA 19%',
                rate: 0.19,
                is_inclusive: row.rateInclusive,
              },
            ],
          },
        },
      ]),
    },
  });

  it('una categoría nueva «IVA 19% Incluido» cobra en el POS exactamente el precio de lista', async () => {
    await service.create(
      {
        name: 'IVA 19% Incluido',
        type: TaxType.PERCENTAGE,
        tax_type: TaxFiscalType.IVA,
        rate: 19,
        is_inclusive: true,
      } as any,
      {},
    );
    const { data } = prisma.tax_categories.create.mock.calls[0][0];
    const persistedCategory = {
      is_inclusive: data.is_inclusive,
      tax_rates: [{ is_inclusive: data.tax_rates.create.is_inclusive }],
    };

    // A product created with this category (no explicit map) inherits «Incluido».
    const assignmentInclusive = resolveIsInclusive(
      1,
      undefined,
      resolveCatalogInclusiveDefault(persistedCategory),
    );
    expect(assignmentInclusive).toBe(true);

    const out = await service.calculateProductTaxes(99, 119000, {
      client: posClient({
        assignmentInclusive,
        rateInclusive: data.tax_rates.create.is_inclusive,
      }) as any,
      store_id: 1,
    });

    // 119000 / 1.19 = 100000 base + 19000 IVA; the customer pays 119000.
    expect(out.total).toBe(119000);
    expect(out.base).toBe(100000);
    expect(out.taxes[0]).toMatchObject({ is_inclusive: true, amount: 19000 });
  });

  it('una categoría «Agregado» (sin Incluido) sigue sumando el IVA encima del precio', async () => {
    await service.create(
      {
        name: 'IVA 19%',
        type: TaxType.PERCENTAGE,
        tax_type: TaxFiscalType.IVA,
        rate: 19,
      } as any,
      {},
    );
    const { data } = prisma.tax_categories.create.mock.calls[0][0];
    const assignmentInclusive = resolveIsInclusive(
      1,
      undefined,
      resolveCatalogInclusiveDefault({
        is_inclusive: data.is_inclusive,
        tax_rates: [{ is_inclusive: data.tax_rates.create.is_inclusive }],
      }),
    );
    expect(assignmentInclusive).toBe(false);

    const out = await service.calculateProductTaxes(99, 100000, {
      client: posClient({
        assignmentInclusive,
        rateInclusive: data.tax_rates.create.is_inclusive,
      }) as any,
      store_id: 1,
    });

    expect(out.total).toBe(119000);
    expect(out.base).toBe(100000);
    expect(out.taxes[0]).toMatchObject({ is_inclusive: false, amount: 19000 });
  });

  it('marcar «Incluido» en una categoría existente no cambia lo que el POS cobra por los productos que ya la tenían', async () => {
    // Before: existing product, assignment stored as Agregado (column default false).
    const before = await service.calculateProductTaxes(99, 100000, {
      client: posClient({
        assignmentInclusive: false,
        rateInclusive: false,
      }) as any,
      store_id: 1,
    });

    // The owner edits the category to «Incluido».
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7 });
    await service.update(7, { is_inclusive: true } as any, {});
    const rateUpdate = prisma.tax_rates.updateMany.mock.calls[0][0];
    expect(rateUpdate).toEqual({
      where: { tax_category_id: 7 },
      data: { is_inclusive: true },
    });

    // After: the rate now says inclusive, but the product's own assignment wins.
    const after = await service.calculateProductTaxes(99, 100000, {
      client: posClient({
        assignmentInclusive: false,
        rateInclusive: rateUpdate.data.is_inclusive,
      }) as any,
      store_id: 1,
    });

    expect(after.total).toBe(before.total);
    expect(after.base).toBe(before.base);
    expect(after.taxes).toEqual(before.taxes);
    expect(after.total).toBe(119000);
  });
});
