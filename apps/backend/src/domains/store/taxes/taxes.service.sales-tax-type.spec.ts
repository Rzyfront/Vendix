import { RequestContextService } from '@common/context/request-context.service';
import { TaxesService } from './taxes.service';
import { OrgTaxesService } from '../../organization/taxes/taxes.service';
import { TaxFiscalType, TaxType } from './dto';
import { Prisma } from '@prisma/client';

/**
 * A3/A4/A5 (impuestos-venta) + C3 (Parte C): «Impuestos de venta» only holds
 * IVA and INC (ICA is hidden like the withholdings). Creating a withholding category, or changing one to that type, is
 * rejected with a clear Spanish error (the same one Vex and the fiscal wizard
 * get, since both go through these services). Legacy withholding rows stay in
 * the database but are no longer listed nor counted.
 */
const WITHHOLDING_TYPES = [
  TaxFiscalType.WITHHOLDING,
  TaxFiscalType.RETEIVA,
  TaxFiscalType.RETEICA,
];
const SALES_ONLY = {
  OR: [
    { tax_type: null },
    { tax_type: { notIn: ['withholding', 'reteiva', 'reteica', 'ica'] } },
  ],
};
const LEGACY_NAME_CONFLICT =
  'Ya existe una retención o un ICA antiguo con ese nombre. Usa otro nombre para el impuesto de venta.';
const NAME_CONFLICT =
  'Ya existe una categoría con ese nombre. Usa otro nombre para el impuesto de venta.';
const MESSAGE =
  'Las retenciones no se crean como impuesto de venta. Las retenciones se configuran en Contabilidad → Retenciones y declaraciones.';

const LEGACY_FROZEN =
  'Esta retención antigua no se puede editar como impuesto de venta. Conviértela a IVA o INC indicando la tarifa, o configura las retenciones en Contabilidad → Retenciones y declaraciones.';

function expectLegacyFrozen(error: any) {
  expect(error.status).toBe(400);
  const body = JSON.stringify(error.getResponse());
  expect(body).toContain('TAX_WITHHOLDING_NOT_SALES_TAX_001');
  expect(body).toContain(LEGACY_FROZEN);
}

const ICA_MESSAGE =
  'El ICA no se cobra en el precio: lo paga el negocio. Consulta tu tarifa en Retenciones y declaraciones → Tarifas ICA.';

// C3 (Parte C): ICA is rejected with its own code.
function expectIcaRejected(error: any) {
  expect(error.status).toBe(400);
  const body = JSON.stringify(error.getResponse());
  expect(body).toContain('TAX_ICA_NOT_SALES_TAX_001');
  expect(body).toContain(ICA_MESSAGE);
}

const LEGACY_ICA_FROZEN =
  'Este ICA antiguo no se puede editar como impuesto de venta. Conviértelo a IVA o INC indicando la tarifa nueva. El ICA lo paga el negocio: consulta tu tarifa en Retenciones y declaraciones → Tarifas ICA.';

// H2 (C3): a legacy ICA row is frozen like the legacy withholdings.
function expectLegacyIcaFrozen(error: any) {
  expect(error.status).toBe(400);
  const body = JSON.stringify(error.getResponse());
  expect(body).toContain('TAX_ICA_NOT_SALES_TAX_001');
  expect(body).toContain(LEGACY_ICA_FROZEN);
}

function expectRejected(error: any) {
  expect(error.status).toBe(400);
  const body = error.getResponse();
  expect(body.error_code ?? body.code ?? JSON.stringify(body)).toContain(
    'TAX_WITHHOLDING_NOT_SALES_TAX_001',
  );
  expect(JSON.stringify(body)).toContain(MESSAGE);
}

describe('TaxesService (tienda) — retenciones no son impuestos de venta', () => {
  let prisma: any;
  let service: TaxesService;

  beforeEach(() => {
    prisma = {
      withoutScope: () => prisma,
      tax_categories: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 1, ...data })),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 7, ...data })),
      },
      tax_rates: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const fiscalScope: any = { requireFiscalScope: jest.fn().mockResolvedValue('STORE') };
    service = new TaxesService(prisma, fiscalScope);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(WITHHOLDING_TYPES)('create con tax_type=%s ⇒ 400 claro y no escribe nada', async (tax_type) => {
    const error = await service
      .create({ name: 'Retención 2.5%', type: TaxType.PERCENTAGE, tax_type, rate: 2.5 } as any, {})
      .catch((e) => e);
    expectRejected(error);
    expect(prisma.tax_categories.create).not.toHaveBeenCalled();
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
    expect(prisma.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('C3: create con tax_type=ica ⇒ 400 TAX_ICA_NOT_SALES_TAX_001 y no escribe', async () => {
    const error = await service
      .create({ name: 'ICA X', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.ICA, rate: 1 } as any, {})
      .catch((e) => e);
    expectIcaRejected(error);
    expect(prisma.tax_categories.create).not.toHaveBeenCalled();
  });

  it('C3: update de un IVA a ica ⇒ 400 y no escribe', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'iva', tax_rates: [] });
    const error = await service.update(7, { tax_type: TaxFiscalType.ICA } as any, {}).catch((e) => e);
    expectIcaRejected(error);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
  });

  it('C3: la conversión de una retención legada a ica ⇒ 400 (ya no es destino válido)', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    const error = await service
      .update(7, { tax_type: TaxFiscalType.ICA, rate: 1 } as any, {})
      .catch((e) => e);
    expect(error.status).toBe(400);
    expect(error.errorCode).toBe('TAX_ICA_NOT_SALES_TAX_001');
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
  });

  it('C3: el listado y los KPIs excluyen ica', async () => {
    await service.findAll({ page: 1, limit: 10 } as any);
    expect(JSON.stringify(prisma.tax_categories.findMany.mock.calls[0][0].where)).toContain(
      '"tax_type":{"notIn":["withholding","reteiva","reteica","ica"]}',
    );
  });

  it('create con IVA sigue funcionando', async () => {
    await service.create(
      { name: 'IVA 19%', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any,
      {},
    );
    expect(prisma.tax_categories.create.mock.calls[0][0].data.tax_type).toBe('iva');
  });

  it.each(WITHHOLDING_TYPES)('update de un IVA a %s ⇒ 400 y no escribe', async (tax_type) => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'iva', tax_rates: [] });
    const error = await service.update(7, { tax_type } as any, {}).catch((e) => e);
    expectRejected(error);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
  });

  // H3 (r3): a legacy withholding row is frozen. The only accepted PATCH is an
  // explicit conversion to a sales type with its rate; archive/restore are
  // separate endpoints and stay allowed.
  it('H3: update de una retención legada solo con nombre ⇒ 400 y no escribe', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    const error = await service.update(7, { name: 'Retención vieja' } as any, {}).catch((e) => e);
    expectLegacyFrozen(error);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
    expect(prisma.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('H3: update de una retención legada con su mismo tipo y sin cambios ⇒ 400', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'reteica', tax_rates: [] });
    const error = await service
      .update(7, { tax_type: TaxFiscalType.RETEICA } as any, {})
      .catch((e) => e);
    expectLegacyFrozen(error);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
  });

  it('H3: conversión de una retención legada a IVA sin tarifa ⇒ 400', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    const error = await service
      .update(7, { tax_type: TaxFiscalType.IVA } as any, {})
      .catch((e) => e);
    expectLegacyFrozen(error);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
  });

  it('H3: conversión de una retención legada a IVA con tarifa está permitida', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    await service.update(7, { tax_type: TaxFiscalType.IVA, rate: 19 } as any, {});
    expect(prisma.tax_categories.update.mock.calls[0][0].data).toEqual({ tax_type: 'iva' });
    expect(prisma.tax_rates.updateMany).toHaveBeenCalledWith({
      where: { tax_category_id: 7 },
      data: { rate: 0.19 },
    });
  });

  it('H3: archivar y restaurar una retención legada siguen permitidos', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    await service.remove(7, {});
    await service.restore(7, {});
    expect(prisma.tax_categories.update).toHaveBeenCalledTimes(2);
  });

  // H2 (C3): a legacy ICA row only accepts an explicit conversion to iva/inc
  // carrying its new rate; renaming or re-rating it is rejected.
  it('H2: ICA legada a IVA sin tarifa ⇒ 400 y no escribe', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'ica', tax_rates: [] });
    const error = await service.update(7, { tax_type: TaxFiscalType.IVA } as any, {}).catch((e) => e);
    expectLegacyIcaFrozen(error);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
    expect(prisma.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('H2: ICA legada a IVA con tarifa nueva está permitida', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'ica', tax_rates: [] });
    await service.update(7, { tax_type: TaxFiscalType.IVA, rate: 19 } as any, {});
    expect(prisma.tax_categories.update.mock.calls[0][0].data).toEqual({ tax_type: 'iva' });
    expect(prisma.tax_rates.updateMany).toHaveBeenCalledWith({
      where: { tax_category_id: 7 },
      data: { rate: 0.19 },
    });
  });

  it('H2: renombrar una ICA legada sin convertirla ⇒ 400 y no escribe', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'ica', tax_rates: [] });
    const error = await service.update(7, { name: 'ICA renombrada' } as any, {}).catch((e) => e);
    expectLegacyIcaFrozen(error);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
  });

  it('H2: cambiar la tarifa de una ICA legada sin convertirla ⇒ 400 y no escribe', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'ica', tax_rates: [] });
    const error = await service
      .update(7, { tax_type: TaxFiscalType.ICA, rate: 1.2 } as any, {})
      .catch((e) => e);
    expectLegacyIcaFrozen(error);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
    expect(prisma.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('H11b: un create concurrente que choca con el índice único (P2002) ⇒ 409 con el mismo texto que organización', async () => {
    prisma.tax_categories.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    const error = await service
      .create({ name: 'IVA 19%', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any, {})
      .catch((e) => e);
    expect(error.status).toBe(409);
    expect(JSON.stringify(error.getResponse())).toContain('SYS_CONFLICT_001');
    expect(JSON.stringify(error.getResponse())).toContain(NAME_CONFLICT);
  });

  it('la lista con búsqueda excluye retenciones sin pisar el OR de la búsqueda', async () => {
    await service.findAll({ page: 1, limit: 10, search: 'ret' } as any);
    const { where } = prisma.tax_categories.findMany.mock.calls[0][0];
    expect(where.AND).toEqual([SALES_ONLY]);
    expect(where.OR).toEqual([{ name: { contains: 'ret', mode: 'insensitive' } }]);
    expect(prisma.tax_categories.count.mock.calls[0][0].where).toBe(where);
  });

  it('H4: create por nombre busca solo entre impuestos de venta (no reescribe una retención oculta)', async () => {
    await service.create(
      { name: 'IVA 19%', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any,
      {},
    );
    expect(prisma.tax_categories.findFirst.mock.calls[0][0].where).toEqual({
      name: 'IVA 19%',
      store_id: 1,
      AND: [SALES_ONLY],
    });
  });

  it('H4: nombre igual al de una retención legada ⇒ 409 claro, sin update ni create', async () => {
    prisma.tax_categories.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 99 });
    const error = await service
      .create(
        { name: 'Retención en la Fuente 2.5%', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any,
        {},
      )
      .catch((e) => e);
    expect(error.status).toBe(409);
    expect(JSON.stringify(error.getResponse())).toContain(LEGACY_NAME_CONFLICT);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
    expect(prisma.tax_categories.create).not.toHaveBeenCalled();
    expect(prisma.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('los KPIs no cuentan las retenciones legadas', async () => {
    await service.getStats();
    expect(prisma.tax_categories.findMany.mock.calls[0][0].where).toEqual({ AND: [SALES_ONLY] });
  });
});

describe('OrgTaxesService — retenciones no son impuestos de venta', () => {
  let base: any;
  let service: OrgTaxesService;

  beforeEach(() => {
    base = {
      stores: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      tax_categories: {
        findFirst: jest.fn().mockResolvedValue({ id: 7, tax_type: 'iva', tax_rates: [] }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 1, ...data })),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 7, ...data })),
      },
      tax_rates: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const fiscalScope: any = { requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION') };
    service = new OrgTaxesService({ withoutScope: () => base } as any, fiscalScope);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(WITHHOLDING_TYPES)('create con tax_type=%s ⇒ 400 claro y no escribe', async (tax_type) => {
    const error = await service
      .create({ name: 'ReteX', type: TaxType.PERCENTAGE, tax_type, rate: 1 } as any, {})
      .catch((e) => e);
    expectRejected(error);
    expect(base.tax_categories.create).not.toHaveBeenCalled();
  });

  it.each(WITHHOLDING_TYPES)('update a %s ⇒ 400 y no escribe', async (tax_type) => {
    const error = await service.update(7, { tax_type } as any, {}).catch((e) => e);
    expectRejected(error);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
  });

  it('C3: create con tax_type=ica ⇒ 400 TAX_ICA_NOT_SALES_TAX_001 y no escribe', async () => {
    const error = await service
      .create({ name: 'ICA X', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.ICA, rate: 1 } as any, {})
      .catch((e) => e);
    expectIcaRejected(error);
    expect(base.tax_categories.create).not.toHaveBeenCalled();
  });

  it('C3: update a ica ⇒ 400 y no escribe', async () => {
    const error = await service.update(7, { tax_type: TaxFiscalType.ICA } as any, {}).catch((e) => e);
    expectIcaRejected(error);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
  });

  it('C3: crear con el nombre de una categoría ica ARCHIVADA ⇒ 409, no la revive', async () => {
    base.tax_categories.findFirst.mockResolvedValueOnce({ id: 50, tax_type: 'ica', archived_at: new Date() });
    const error = await service
      .create({ name: 'ICA Bogotá', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any, {})
      .catch((e) => e);
    expect(error.status).toBe(409);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
    expect(base.tax_categories.create).not.toHaveBeenCalled();
  });

  it('H3: update de una retención legada solo con nombre ⇒ 400 y no escribe', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    const error = await service.update(7, { name: 'Retención vieja' } as any, {}).catch((e) => e);
    expectLegacyFrozen(error);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
    expect(base.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('H3: update de una retención legada con su mismo tipo y sin cambios ⇒ 400', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'reteiva', tax_rates: [] });
    const error = await service
      .update(7, { tax_type: TaxFiscalType.RETEIVA } as any, {})
      .catch((e) => e);
    expectLegacyFrozen(error);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
  });

  it('H3: conversión de una retención legada a INC sin tarifa ⇒ 400', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    const error = await service
      .update(7, { tax_type: TaxFiscalType.INC } as any, {})
      .catch((e) => e);
    expectLegacyFrozen(error);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
  });

  it('H3: conversión de una retención legada a INC con tarifa está permitida', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    await service.update(7, { tax_type: TaxFiscalType.INC, rate: 8 } as any, {});
    expect(base.tax_categories.update.mock.calls[0][0].data).toEqual({ tax_type: 'inc' });
    expect(base.tax_rates.updateMany).toHaveBeenCalledWith({
      where: { tax_category_id: 7 },
      data: { rate: 0.08 },
    });
  });

  it('H3: archivar y restaurar una retención legada siguen permitidos', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    await service.remove(7, {});
    await service.restore(7, {});
    expect(base.tax_categories.update).toHaveBeenCalledTimes(2);
  });

  // H2 (C3): a legacy ICA row only accepts an explicit conversion to iva/inc
  // carrying its new rate; renaming or re-rating it is rejected.
  it('H2: ICA legada a IVA sin tarifa ⇒ 400 y no escribe', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'ica', tax_rates: [] });
    const error = await service.update(7, { tax_type: TaxFiscalType.IVA } as any, {}).catch((e) => e);
    expectLegacyIcaFrozen(error);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
    expect(base.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('H2: ICA legada a IVA con tarifa nueva está permitida', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'ica', tax_rates: [] });
    await service.update(7, { tax_type: TaxFiscalType.IVA, rate: 19 } as any, {});
    expect(base.tax_categories.update.mock.calls[0][0].data).toEqual({ tax_type: 'iva' });
    expect(base.tax_rates.updateMany).toHaveBeenCalledWith({
      where: { tax_category_id: 7 },
      data: { rate: 0.19 },
    });
  });

  it('H2: renombrar una ICA legada sin convertirla ⇒ 400 y no escribe', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'ica', tax_rates: [] });
    const error = await service.update(7, { name: 'ICA renombrada' } as any, {}).catch((e) => e);
    expectLegacyIcaFrozen(error);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
  });

  it('H2: cambiar la tarifa de una ICA legada sin convertirla ⇒ 400 y no escribe', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'ica', tax_rates: [] });
    const error = await service
      .update(7, { tax_type: TaxFiscalType.ICA, rate: 1.2 } as any, {})
      .catch((e) => e);
    expectLegacyIcaFrozen(error);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
    expect(base.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('H11c: crear con el nombre de un impuesto de venta ARCHIVADO lo revive con los datos nuevos', async () => {
    base.tax_categories.findFirst.mockResolvedValue({
      id: 50,
      tax_type: 'iva',
      archived_at: new Date('2026-01-01'),
    });
    await service.create(
      { name: 'IVA 5%', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.INC, rate: 8, is_inclusive: true } as any,
      {},
    );
    expect(base.tax_categories.create).not.toHaveBeenCalled();
    expect(base.tax_rates.updateMany).toHaveBeenCalledWith({
      where: { tax_category_id: 50 },
      data: { rate: 0.08, is_inclusive: true },
    });
    const { where, data } = base.tax_categories.update.mock.calls[0][0];
    expect(where).toEqual({ id: 50 });
    expect(data).toEqual({
      description: undefined,
      tax_type: 'inc',
      is_inclusive: true,
      archived_at: null,
    });
  });

  it('H4/H7: crear con el nombre de una retención legada oculta ⇒ 409 con el mismo texto que tienda', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 99, tax_type: 'withholding' });
    const error = await service
      .create({ name: 'Retención vieja', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any, {})
      .catch((e) => e);
    expect(error.status).toBe(409);
    expect(JSON.stringify(error.getResponse())).toContain(LEGACY_NAME_CONFLICT);
    expect(base.tax_categories.create).not.toHaveBeenCalled();
  });

  it('H7: crear con el nombre de un impuesto de venta visible ⇒ 409 genérico', async () => {
    base.tax_categories.findFirst.mockResolvedValue({ id: 98, tax_type: 'iva' });
    const error = await service
      .create({ name: 'IVA 19%', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any, {})
      .catch((e) => e);
    expect(error.status).toBe(409);
    expect(JSON.stringify(error.getResponse())).toContain(NAME_CONFLICT);
    expect(base.tax_categories.create).not.toHaveBeenCalled();
  });

  it('H7: un create concurrente que choca con el índice único (P2002) ⇒ 409 SYS_CONFLICT_001', async () => {
    base.tax_categories.findFirst.mockResolvedValue(null);
    base.tax_categories.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    const error = await service
      .create({ name: 'IVA 19%', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any, {})
      .catch((e) => e);
    expect(error.status).toBe(409);
    expect(JSON.stringify(error.getResponse())).toContain('SYS_CONFLICT_001');
    expect(JSON.stringify(error.getResponse())).toContain(NAME_CONFLICT);
  });

  it('H4: nombre libre ⇒ crea normalmente', async () => {
    base.tax_categories.findFirst.mockResolvedValue(null);
    await service.create({ name: 'IVA 19%', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any, {});
    expect(base.tax_categories.create).toHaveBeenCalledTimes(1);
  });

  it('la lista y los KPIs excluyen las retenciones legadas', async () => {
    await service.findAll({ page: 1, limit: 10 } as any);
    expect(base.tax_categories.findMany.mock.calls[0][0].where).toEqual({
      organization_id: 10,
      store_id: null,
      archived_at: null,
      AND: [SALES_ONLY],
    });
    await service.getStats();
    expect(base.tax_categories.findMany.mock.calls[1][0].where).toEqual({
      organization_id: 10,
      store_id: null,
      AND: [SALES_ONLY],
    });
  });
});
