import { NotFoundException } from '@nestjs/common';
import { DianConfigController } from './dian-config.controller';

describe('DianConfigController (tienda) — sondeo del job del set de pruebas', () => {
  const build = (guardError?: Error) => {
    const config = { getConfigById: jest.fn().mockResolvedValue({ id: 7 }) };
    if (guardError) config.getConfigById.mockRejectedValue(guardError);
    const test = {
      enqueueTestSet: jest.fn().mockResolvedValue({ job_id: '1' }),
      createTestNumbering: jest.fn().mockResolvedValue({ id: 3 }),
      getTestSetJobStatus: jest.fn().mockResolvedValue({ state: 'completed' }),
    };
    const response = { success: jest.fn((d) => d) };
    const controller = new DianConfigController(
      config as any,
      test as any,
      {} as any,
      {} as any,
      response as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { controller, config, test };
  };

  it('carga la configuración con scope y luego sondea el job', async () => {
    const { controller, config, test } = build();
    await controller.getTestSetJobStatus(7, '55');
    expect(config.getConfigById).toHaveBeenCalledWith(7);
    expect(test.getTestSetJobStatus).toHaveBeenCalledWith('55', 7);
  });

  it('con una configuración ajena (DIAN_CONFIG_001) no consulta el job', async () => {
    const { controller, test } = build(new NotFoundException('DIAN_CONFIG_001'));
    await expect(controller.getTestSetJobStatus(7, '55')).rejects.toThrow();
    expect(test.getTestSetJobStatus).not.toHaveBeenCalled();
  });

  it('la configuración que lleva la organización no se cambia desde una tienda; la propia sí', async () => {
    const { controller, config, test } = build();
    const send = () => controller.runSupportTestSet(7, { resolution_id: 9 } as any);
    const number = () => controller.createSupportTestNumbering(7, {} as any);
    config.getConfigById.mockResolvedValue({ id: 7, store_id: null });
    await expect(send()).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    await expect(number()).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect(test.enqueueTestSet).not.toHaveBeenCalled();
    expect(test.createTestNumbering).not.toHaveBeenCalled();

    config.getConfigById.mockResolvedValue({ id: 7, store_id: 4 });
    await send();
    await number();
    expect(test.enqueueTestSet).toHaveBeenCalledTimes(1);
    expect(test.createTestNumbering).toHaveBeenCalledTimes(1);
  });
});
