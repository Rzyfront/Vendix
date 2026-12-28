import { RequestContextService } from '@common/context/request-context.service';
import { WithholdingFlowService } from './withholding-flow.service';
import { WithholdingResolverService } from './withholding-resolver.service';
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

  const labor = { ...own, id: 7, code: 'SAL', name: 'Salarios y Pagos  Laborales' };

  it('no enlaza el concepto de salarios a una compra', async () => {
    concepts.findFirst.mockResolvedValue(labor);
    await expect(service.followOfficialConcept('RF_COMPRAS', 7)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
    expect(concepts.update).not.toHaveBeenCalled();
  });

  it('no crea uno nuevo que compita con el que ya usa la organización', async () => {
    concepts.findMany.mockResolvedValue([labor, own]);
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
    // El de salarios no compite; el del mismo código está inactivo.
    concepts.findMany.mockResolvedValue([labor]);
    concepts.findFirst.mockResolvedValueOnce({ ...own, code: 'RF_COMPRAS', is_active: false });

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

  it('Vex pide justo la tarifa propia: también deja de seguir la tabla', async () => {
    concepts.findFirst.mockResolvedValue({ ...own, official_code: 'RF_COMPRAS' });
    await service.updateConcept(5, { rate: 0.035 }, { unfollow_official: true });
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

describe('autorretención de las ventas y tabla oficial (QUI-1208)', () => {
  const BASE = 10_000_000;
  const COMPRAS = { ...official, code: 'COMPRAS', name: 'Compras' };
  const ARRIENDO = {
    ...official,
    id: 10,
    code: 'ARRIENDO_INMUEBLES',
    name: 'Arrendamiento de inmuebles',
    data: { ...official.data, rate: 0.035, applies_to: 'rent' },
  };
  const RETEIVA = {
    ...official,
    id: 11,
    code: 'RETEIVA',
    name: 'ReteIVA',
    data: { ...official.data, rate: 0.15, withholding_type: 'reteiva' },
  };
  const follows = (id: number, { code, data }: typeof official, over = {}) => ({
    ...own,
    id,
    code,
    ...data,
    is_active: true,
    official_code: code,
    official_since: new Date('2026-08-01T00:00:00Z'),
    ...over,
  });

  const build = (fiscal_data: Record<string, unknown>, rows: unknown[] = []) => {
    const prisma = {
      withholding_concepts: { findMany: jest.fn().mockResolvedValue(rows) },
      official_fiscal_versions: {
        findMany: jest.fn().mockResolvedValue([COMPRAS, ARRIENDO, RETEIVA]),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({ settings: { fiscal_data } }),
      },
      organization_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    } as any;
    const calculator = { getUvtValue: jest.fn().mockResolvedValue(52_374) } as any;
    const flow = new WithholdingFlowService(
      prisma,
      { requireFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
      new WithholdingResolverService(prisma, calculator),
      calculator,
    );
    const service = new WithholdingTaxService(
      prisma,
      calculator,
      undefined as any,
      undefined as any,
      undefined as any,
      flow,
      undefined as any,
    );
    return { flow, service };
  };
  const marked = async (fiscal_data: Record<string, unknown>) =>
    (await build(fiscal_data).service.findOfficialConcepts())
      .filter((concept) => concept.may_change_self_withholding)
      .map((concept) => concept.code)
      .sort();

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  // El motor no cambia: estos valores son la razón del aviso.
  it.each([
    ['solo Compras oficial', [follows(1, COMPRAS)], 250_000],
    ['Compras y Arrendamiento oficiales', [follows(1, COMPRAS), follows(2, ARRIENDO)], 350_000],
    [
      'propios: Compras desde 27 UVT y Arriendo desde 10',
      [
        follows(1, COMPRAS, { official_code: null, min_uvt_threshold: 27 }),
        follows(2, ARRIENDO, { official_code: null }),
      ],
      250_000,
    ],
    [
      'ese Compras pasa a seguir la tabla',
      [
        follows(1, COMPRAS, { min_uvt_threshold: 27 }),
        follows(2, ARRIENDO, { official_code: null }),
      ],
      350_000,
    ],
  ])('%s: la venta autorretiene lo del informe', async (_case, rows, amount) => {
    const { flow } = build({ is_self_withholder: true }, rows);
    const { lines } = await flow.resolveSelf({
      organization_id: 1,
      store_id: 2,
      base: BASE,
      on_date: '2026-12-23',
    });
    expect(lines.map((line) => line.amount)).toEqual([amount]);
  });

  it('marca los conceptos de retefuente que pueden cambiarla, no el reteIVA', async () => {
    await expect(marked({ is_self_withholder: true })).resolves.toEqual([
      'ARRIENDO_INMUEBLES',
      'COMPRAS',
    ]);
  });

  it('no marca nada si no es autorretenedora o está en el régimen simple', async () => {
    await expect(marked({ is_self_withholder: false })).resolves.toEqual([]);
    await expect(
      marked({ is_self_withholder: true, tax_regime: 'SIMPLE' }),
    ).resolves.toEqual([]);
  });
});
