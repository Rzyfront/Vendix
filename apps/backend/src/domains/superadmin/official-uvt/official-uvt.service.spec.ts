import { missingUvtYears, OfficialUvtService } from './official-uvt.service';

describe('missingUvtYears (QUI-1207)', () => {
  it('pide la del año siguiente solo desde diciembre, hora de Bogotá', () => {
    // 30-nov 23:59 en Bogotá ya es 1-dic en UTC: todavía no se avisa.
    expect(missingUvtYears(new Date('2026-12-01T04:59:00Z'), [2026])).toEqual([]);
    expect(missingUvtYears(new Date('2026-12-01T05:00:00Z'), [2026])).toEqual([2027]);
    expect(missingUvtYears(new Date('2026-12-22T12:00:00Z'), [2026, 2027])).toEqual([]);
  });

  it('avisa siempre que falte la del año en curso', () => {
    expect(missingUvtYears(new Date('2027-01-02T12:00:00Z'), [2026])).toEqual([2027]);
  });
});

describe('OfficialUvtService (QUI-1207)', () => {
  const model = {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  };
  const service = new OfficialUvtService({ official_uvt_values: model } as any);

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers({ now: new Date('2026-12-22T12:00:00Z') });
  });
  afterEach(() => jest.useRealTimers());

  it('lista los valores y los años que faltan', async () => {
    model.findMany.mockResolvedValue([{ year: 2026, value_cop: '52374.00' }]);
    await expect(service.findAll()).resolves.toEqual({
      values: [{ year: 2026, value_cop: 52374 }],
      missing_years: [2027],
    });
  });

  it('registra el año siguiente con vigencia desde el 1 de enero', async () => {
    await service.create({ year: 2027, value_cop: 55000, source_ref: ' Res. X ' }, 4);
    const { data } = model.create.mock.calls[0][0];
    expect(data).toMatchObject({ year: 2027, source_ref: 'Res. X', updated_by: 4 });
    expect(data.effective_from.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('rechaza un año más allá del siguiente', async () => {
    await expect(
      service.create({ year: 2072, value_cop: 55000 }, null),
    ).rejects.toMatchObject({ errorCode: 'OFFICIAL_UVT_YEAR_INVALID' });
    expect(model.create).not.toHaveBeenCalled();
  });

  it('un año repetido responde que ya existe, sin pisarlo', async () => {
    model.create.mockRejectedValue({ code: 'P2002' });
    await expect(
      service.create({ year: 2026, value_cop: 1 }, null),
    ).rejects.toMatchObject({ errorCode: 'OFFICIAL_UVT_EXISTS' });
  });

  it('editar un año que no está registrado responde no encontrado', async () => {
    model.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      service.update(2024, { value_cop: 47065 }, null),
    ).rejects.toMatchObject({ errorCode: 'OFFICIAL_UVT_NOT_FOUND' });
  });
});
