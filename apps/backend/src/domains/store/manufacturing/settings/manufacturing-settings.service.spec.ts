import { RequestContextService } from '@common/context/request-context.service';
import { ManufacturingSettingsService } from './manufacturing-settings.service';

describe('ManufacturingSettingsService', () => {
  let prisma: any;
  let service: ManufacturingSettingsService;

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 1 } as any);
    prisma = {
      manufacturing_settings: {
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      inventory_locations: { findFirst: jest.fn() },
      chart_of_accounts: { findFirst: jest.fn() },
    };
    service = new ManufacturingSettingsService(prisma);
  });

  afterEach(() => jest.restoreAllMocks());

  it('devuelve los valores por defecto cuando no hay fila', async () => {
    prisma.manufacturing_settings.findFirst.mockResolvedValue(null);
    await expect(service.get()).resolves.toEqual({
      default_input_location_id: null,
      default_output_location_id: null,
      cost_method: 'fifo',
      lot_required: false,
      wip_account_id: null,
    });
  });

  it('crea la fila en el primer PATCH', async () => {
    prisma.manufacturing_settings.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        default_input_location_id: null,
        default_output_location_id: null,
        cost_method: 'cpp',
        lot_required: true,
        wip_account_id: null,
      });
    const result = await service.update({ cost_method: 'cpp', lot_required: true });
    expect(prisma.manufacturing_settings.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ store_id: 1, cost_method: 'cpp', lot_required: true }),
    });
    expect(result.cost_method).toBe('cpp');
    expect(result.lot_required).toBe(true);
  });

  it('actualiza la fila existente y valida la bodega', async () => {
    prisma.manufacturing_settings.findFirst
      .mockResolvedValueOnce({ id: 9 })
      .mockResolvedValueOnce({ cost_method: 'fifo', lot_required: false });
    prisma.inventory_locations.findFirst.mockResolvedValue({ id: 5 });
    await service.update({ default_input_location_id: 5 });
    expect(prisma.manufacturing_settings.update).toHaveBeenCalledWith({
      where: { id: 9 },
      data: expect.objectContaining({ default_input_location_id: 5 }),
    });
  });

  it('rechaza una bodega inexistente', async () => {
    prisma.inventory_locations.findFirst.mockResolvedValue(null);
    await expect(
      service.update({ default_output_location_id: 99 }),
    ).rejects.toMatchObject({ errorCode: 'MFG_INVALID_LOCATION' });
    expect(prisma.manufacturing_settings.create).not.toHaveBeenCalled();
  });

  /**
   * r4 H4 — Como contador de una planta, la cuenta de productos en proceso
   * solo acepta una auxiliar activa de 1410 «Productos en proceso» o de 71
   * «Costos de producción» del plan de mi tienda; si elijo otra, no se guarda
   * y veo por qué.
   */
  describe('cuenta de productos en proceso (r4 H4)', () => {
    const account = (over: Record<string, unknown>) => ({
      code: '141005', name: 'Productos en proceso', is_active: true, accepts_entries: true, ...over,
    });

    it('guarda una auxiliar activa de 1410 leída del plan de la tienda', async () => {
      prisma.manufacturing_settings.findFirst
        .mockResolvedValueOnce({ id: 9 })
        .mockResolvedValueOnce({ cost_method: 'fifo', lot_required: false, wip_account_id: 40 });
      prisma.chart_of_accounts.findFirst.mockResolvedValue(account({}));
      await service.update({ wip_account_id: 40 });
      expect(prisma.chart_of_accounts.findFirst.mock.calls[0][0].where).toEqual({ id: 40 });
      expect(prisma.manufacturing_settings.update).toHaveBeenCalledWith({
        where: { id: 9 },
        data: expect.objectContaining({ wip_account_id: 40 }),
      });
    });

    it('acepta una auxiliar de 71 y permite quitarla con null', async () => {
      prisma.manufacturing_settings.findFirst.mockResolvedValue({ id: 9 });
      prisma.chart_of_accounts.findFirst.mockResolvedValue(account({ code: '710505', name: 'Materia prima' }));
      await service.update({ wip_account_id: 41 });
      await service.update({ wip_account_id: null });
      expect(prisma.chart_of_accounts.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.manufacturing_settings.update).toHaveBeenLastCalledWith({
        where: { id: 9 },
        data: expect.objectContaining({ wip_account_id: null }),
      });
    });

    // r8 H10 — Como jefe de producción, quiero guardar otros ajustes aunque
    // la cuenta de proceso guardada antes de la regla ya no sea válida.
    it('r8 H10: la misma cuenta guardada no se revalida', async () => {
      prisma.manufacturing_settings.findFirst.mockResolvedValue({ id: 9, wip_account_id: 42 });
      prisma.chart_of_accounts.findFirst.mockResolvedValue(account({ code: '1410', accepts_entries: false }));
      await service.update({ wip_account_id: 42, lot_required: true });
      expect(prisma.chart_of_accounts.findFirst).not.toHaveBeenCalled();
      expect(prisma.manufacturing_settings.update).toHaveBeenCalled();
    });

    it.each([
      ['de otra clase', account({ code: '110505', name: 'Caja general' }), 'no corresponde'],
      ['de agrupación', account({ code: '1410', accepts_entries: false }), 'es de agrupación'],
      ['inactiva', account({ is_active: false }), 'está inactiva'],
      ['de otra entidad o inexistente', null, 'no existe en el plan de cuentas'],
    ])('rechaza una cuenta %s sin guardar', async (_c, row, text) => {
      prisma.chart_of_accounts.findFirst.mockResolvedValue(row);
      const error: any = await service.update({ wip_account_id: 42 }).catch((e) => e);
      expect(error).toMatchObject({ errorCode: 'ACC_ENTITY_ACCOUNT_001' });
      expect(error.message).toContain(text);
      expect(prisma.manufacturing_settings.create).not.toHaveBeenCalled();
      expect(prisma.manufacturing_settings.update).not.toHaveBeenCalled();
    });
  });
});
