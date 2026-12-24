import { OfficialFiscalService } from './official-fiscal.service';

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const data = {
  rate: 0.025,
  min_uvt_threshold: 10,
  applies_to: 'purchase',
  supplier_type_filter: 'any',
  withholding_type: 'retefuente',
};
const row = (over: object = {}) => ({
  id: 1,
  kind: 'withholding',
  code: 'RF_COMPRAS',
  name: 'Compras',
  data,
  effective_from: day('2027-01-01'),
  status: 'draft',
  needs_review: false,
  source_ref: 'Decreto 572 de 2025',
  source_url: 'https://www.dian.gov.co',
  ...over,
});

describe('OfficialFiscalService (QUI-1208)', () => {
  const model = {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
  };
  const audit = { log: jest.fn() };
  const service = new OfficialFiscalService(
    { official_fiscal_versions: model } as any,
    audit as any,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    // 31-dic 23:00 en Bogotá: en UTC ya es 2027.
    jest.useFakeTimers({ now: new Date('2027-01-01T04:00:00Z') });
    model.updateMany.mockResolvedValue({ count: 1 });
  });
  afterEach(() => jest.useRealTimers());

  it('distingue borrador, programada, vigente y anterior, con el día de Colombia', async () => {
    model.findMany.mockResolvedValue([
      row({ status: 'active' }),
      row({ id: 2, status: 'active', effective_from: day('2026-07-01') }),
      row({ id: 3, status: 'active', effective_from: day('2025-01-01') }),
      row({ id: 4, code: 'OTRO' }),
    ]);
    const states = (await service.findAll()).map((item) => item.state);
    expect(states).toEqual(['scheduled', 'current', 'past', 'draft']);
  });

  it('una versión nueva nace en borrador', async () => {
    model.findFirst.mockResolvedValue(row());
    await service.create(
      { kind: 'withholding', code: 'RF_COMPRAS', name: 'Compras', data, effective_from: '2027-01-01' } as any,
      4,
    );
    expect(model.create.mock.calls[0][0].data).toMatchObject({ status: 'draft', updated_by: 4 });
  });

  it('una versión no puede cambiar de operación: quien la sigue aceptó otra cosa', async () => {
    model.findFirst.mockResolvedValue(row());
    await expect(
      service.create(
        { kind: 'withholding', code: 'RF_COMPRAS', name: 'x', data: { ...data, applies_to: 'service' }, effective_from: '2027-01-01' } as any,
        null,
      ),
    ).rejects.toMatchObject({ errorCode: 'OFFICIAL_FISCAL_INVALID' });
    expect(model.create).not.toHaveBeenCalled();
  });

  it('repetir código y fecha responde que ya existe', async () => {
    model.findFirst.mockResolvedValue(null);
    model.create.mockRejectedValue({ code: 'P2002' });
    await expect(
      service.create({ kind: 'withholding', code: 'A1', name: 'x', data, effective_from: '2027-01-01' } as any, null),
    ).rejects.toMatchObject({ errorCode: 'OFFICIAL_FISCAL_EXISTS' });
  });

  it('activar exige confirmar la revisión del contador y tener norma y enlace', async () => {
    model.findUnique.mockResolvedValue(row());
    await expect(service.activate(1, false, null)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
    model.findUnique.mockResolvedValue(row({ source_url: null }));
    await expect(service.activate(1, true, null)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
    expect(model.updateMany).not.toHaveBeenCalled();

    model.findUnique.mockResolvedValue(row());
    await service.activate(1, true, 9);
    expect(model.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 1, status: 'draft', data: { equals: data } },
      data: { status: 'active', updated_by: 9 },
    });
  });

  it('no activa un borrador que otra persona cambió mientras se revisaba', async () => {
    model.findUnique.mockResolvedValue(row());
    model.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.activate(1, true, null)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
  });

  it('una categoría no se activa antes que su tarifa', async () => {
    model.findUnique.mockResolvedValue(
      row({ kind: 'product_category', code: 'HUEVOS', data: { tax_rate_code: 'EXENTO', examples: [], condition: null } }),
    );
    model.findFirst.mockResolvedValue(null);
    await expect(service.activate(1, true, null)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
  });

  it('lo que ya rige no se edita ni se borra', async () => {
    model.findUnique.mockResolvedValue(
      row({ status: 'active', effective_from: day('2026-07-01') }),
    );
    model.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.update(1, { name: 'Otro' }, null)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_LOCKED',
    });
    await expect(service.remove(1)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_LOCKED',
    });
    expect(model.updateMany).not.toHaveBeenCalled();
  });

  it('retirar la vigente la vuelve borrador por validar, con motivo y valores registrados', async () => {
    model.findUnique.mockResolvedValue(
      row({ status: 'active', effective_from: day('2026-12-31'), notes: 'Nota' }),
    );
    model.findFirst.mockResolvedValue(null);
    await service.withdraw(1, 'Tarifa mal escrita', 9);
    expect(model.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 1, status: 'active' },
      data: {
        status: 'draft',
        needs_review: true,
        notes: 'Nota\nRetirada el 2026-12-31: Tarifa mal escrita',
        updated_by: 9,
      },
    });
    expect(audit.log.mock.calls[0][0]).toMatchObject({
      userId: 9,
      resourceId: 1,
      oldValues: { data, effective_from: '2026-12-31', status: 'active' },
      metadata: { reason: 'Tarifa mal escrita' },
    });
  });

  it('no retira un borrador, una programada ni una anterior', async () => {
    model.findFirst.mockResolvedValue(null);
    for (const over of [{}, { status: 'active' }]) {
      model.findUnique.mockResolvedValue(row(over));
      await expect(service.withdraw(1, 'x', null)).rejects.toMatchObject({
        errorCode: 'OFFICIAL_FISCAL_INVALID',
      });
    }
    model.findUnique.mockResolvedValue(
      row({ status: 'active', effective_from: day('2026-01-01') }),
    );
    model.findFirst.mockResolvedValue(row({ id: 2, status: 'active' }));
    await expect(service.withdraw(1, 'x', null)).rejects.toMatchObject({
      errorCode: 'OFFICIAL_FISCAL_INVALID',
    });
    expect(model.updateMany).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('editar una versión programada la devuelve a borrador', async () => {
    model.findUnique.mockResolvedValue(row({ status: 'active' }));
    await service.update(1, { name: 'Otro' }, null);
    expect(model.updateMany.mock.calls[0][0].data).toMatchObject({ name: 'Otro', status: 'draft' });
  });

  it('activar los confirmados deja fuera los que tienen dudas y reporta los que no pudo', async () => {
    model.findMany.mockResolvedValue([row(), row({ id: 2, name: 'Sin norma' })]);
    model.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === 2 ? row({ id: 2, source_ref: null }) : row(),
    );
    const result = await service.activateConfirmed('withholding', true, null);
    expect(model.findMany.mock.calls[0][0].where).toEqual({
      kind: 'withholding',
      status: 'draft',
      needs_review: false,
    });
    expect(result).toMatchObject({ activated: 1, skipped: [{ id: 2, name: 'Sin norma' }] });
  });
});
