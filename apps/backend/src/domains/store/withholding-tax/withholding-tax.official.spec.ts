import { RequestContextService } from '@common/context/request-context.service';
import { WithholdingTaxService } from './withholding-tax.service';

const official = {
  id: 9,
  code: 'RF_COMPRAS',
  name: 'Compras generales',
  status: 'active',
  effective_from: new Date('2026-07-01T00:00:00Z'),
  source_ref: 'Decreto',
  source_url: 'https://dian',
  data: {
    rate: 0.025,
    min_uvt_threshold: 10,
    applies_to: 'purchase',
    supplier_type_filter: 'any',
    withholding_type: 'retefuente',
  },
};
const own = {
  id: 5,
  code: 'RTE',
  name: 'Mi concepto',
  rate: '0.03500',
  min_uvt_threshold: '27.00',
  applies_to: 'purchase',
  supplier_type_filter: 'any',
  withholding_type: 'retefuente',
  official_code: null,
  official_since: null,
};

describe('seguir la tabla oficial de retenciones (QUI-1208)', () => {
  const concepts = { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn() };
  const versions = { findMany: jest.fn() };
  const service = new WithholdingTaxService(
    { withholding_concepts: concepts, official_fiscal_versions: versions } as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    // 23-dic 22:00 en Bogotá.
    jest.useFakeTimers({ now: new Date('2026-12-24T03:00:00Z') });
    versions.findMany.mockResolvedValue([official]);
  });
  afterEach(() => jest.useRealTimers());

  it('quien no sigue nada ve sus conceptos igual y sin consultar la tabla', async () => {
    concepts.findMany.mockResolvedValue([own]);
    await expect(service.findAllConcepts()).resolves.toEqual([{ ...own, official: null }]);
    expect(versions.findMany).not.toHaveBeenCalled();
  });

  it('con fecha de documento trae la versión de esa fecha; antes de aceptarla, ninguna', async () => {
    concepts.findMany.mockResolvedValue([
      { ...own, official_code: 'RF_COMPRAS', official_since: new Date('2026-12-23T00:00:00Z') },
    ]);
    versions.findMany.mockImplementation(async ({ where }: any) =>
      [
        { ...official, effective_from: new Date('2027-01-01T00:00:00Z'), data: { ...official.data, rate: 0.03 } },
        official,
      ].filter((version) => version.effective_from <= where.effective_from.lte),
    );
    const rate_on = async (on_date?: string) =>
      (await service.findAllConcepts(on_date))[0].official?.rate;

    expect(await rate_on()).toBe(0.025);
    expect(await rate_on('2026-12-31')).toBe(0.025);
    expect(await rate_on('2027-01-01')).toBe(0.03);
    expect(await rate_on('2026-12-22')).toBeUndefined();
  });

  it.each(['2027-02-30', 'ayer', '2027-1-1'])('rechaza la fecha «%s»', async (on_date) => {
    await expect(service.findAllConcepts(on_date)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
  });

  it('aceptar rige desde hoy (Colombia) y no reescribe la tarifa propia', async () => {
    concepts.findFirst.mockResolvedValue(own);
    await service.followOfficialConcept('RF_COMPRAS', 5);
    expect(concepts.update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: {
        official_code: 'RF_COMPRAS',
        official_since: new Date('2026-12-23T00:00:00.000Z'),
      },
    });
  });

  it('aceptar de nuevo no mueve la fecha desde la que ya rige', async () => {
    concepts.findFirst.mockResolvedValue({
      ...own,
      official_code: 'RF_COMPRAS',
      official_since: new Date('2026-08-01T00:00:00Z'),
    });
    await service.followOfficialConcept('RF_COMPRAS', 5);
    expect(concepts.update).not.toHaveBeenCalled();
  });

  it('no enlaza un concepto de otra operación', async () => {
    concepts.findFirst.mockResolvedValue({ ...own, applies_to: 'service' });
    await expect(service.followOfficialConcept('RF_COMPRAS', 5)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
    expect(concepts.update).not.toHaveBeenCalled();
  });

  it('no crea uno nuevo que compita con el que ya usa la organización', async () => {
    concepts.findFirst.mockResolvedValue(own);
    await expect(service.followOfficialConcept('RF_COMPRAS')).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
  });

  it('si ya existe inactivo con ese código, dice cuál es y cómo recuperarlo', async () => {
    const with_scope = new WithholdingTaxService(
      { withholding_concepts: concepts, official_fiscal_versions: versions } as any,
      undefined as any,
      undefined as any,
      undefined as any,
      undefined as any,
      undefined as any,
      undefined as any,
    );
    (with_scope as any).fiscalScope = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 3 }),
    };
    const context = jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1 } as any);
    // Sin rival activo; el del mismo código está inactivo.
    concepts.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...own, code: 'RF_COMPRAS', is_active: false });

    await expect(with_scope.followOfficialConcept('RF_COMPRAS')).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
      message: expect.stringContaining('«Mi concepto» ya existe con ese código, pero está inactivo'),
    });
    context.mockRestore();
  });

  it('un código sin versión vigente responde no encontrado', async () => {
    versions.findMany.mockResolvedValue([]);
    await expect(service.followOfficialConcept('RF_COMPRAS', 5)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_NOT_FOUND',
    });
  });

  it('editar solo el nombre sigue la tabla aunque la pantalla mande 3,5 / 100', async () => {
    concepts.findFirst.mockResolvedValue({ ...own, official_code: 'RF_COMPRAS' });
    await service.updateConcept(5, { name: 'Otro', rate: 3.5 / 100, min_uvt_threshold: 27 });
    const { data } = concepts.update.mock.calls[0][0];
    expect(data.name).toBe('Otro');
    expect(data).not.toHaveProperty('official_code');
  });

  it('cambiar a mano la tarifa deja de seguir la tabla', async () => {
    concepts.findFirst.mockResolvedValue({ ...own, official_code: 'RF_COMPRAS' });
    await service.updateConcept(5, { rate: 0.04 });
    expect(concepts.update.mock.calls[0][0].data).toMatchObject({
      official_code: null,
      official_since: null,
    });
  });

  it('dejar de seguir vuelve a los valores propios', async () => {
    concepts.findFirst.mockResolvedValue({ ...own, official_code: 'RF_COMPRAS' });
    await service.unfollowOfficialConcept(5);
    expect(concepts.update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { official_code: null, official_since: null },
    });
  });
});
