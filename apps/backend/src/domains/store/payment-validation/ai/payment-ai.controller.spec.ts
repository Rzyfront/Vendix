import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
jest.mock('./payment-ai-query.service', () => ({ PaymentAiQueryService: class {} }));

import { PaymentAiController } from './payment-ai.controller';

describe('PaymentAiController (QUI-1197 F4, H14)', () => {
  const perms = (method: keyof PaymentAiController) =>
    Reflect.getMetadata(PERMISSIONS_KEY, PaymentAiController.prototype[method]);

  it('va detrás del guard de permisos', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, PaymentAiController)).toContain(PermissionsGuard);
  });

  it('ver la lectura y el consumo exige store:payments:view', () => {
    expect(perms('detail')).toEqual(['store:payments:view']);
    expect(perms('usage')).toEqual(['store:payments:view']);
  });

  it('«Volver a analizar» exige store:payments:validate', () => {
    expect(perms('reanalyze')).toEqual(['store:payments:validate']);
  });

  it('las rutas son las del contrato', () => {
    expect(Reflect.getMetadata('path', PaymentAiController)).toBe('store/payment-center');
    expect(Reflect.getMetadata('path', PaymentAiController.prototype.detail)).toBe('payments/:ref/ai');
    expect(Reflect.getMetadata('path', PaymentAiController.prototype.reanalyze)).toBe('payments/:ref/ai/reanalyze');
    expect(Reflect.getMetadata('path', PaymentAiController.prototype.usage)).toBe('assistant/ai-usage');
  });

  it('delega en el servicio y envuelve la respuesta', async () => {
    const query = {
      get: jest.fn().mockResolvedValue({ status: 'read' }),
      reanalyze: jest.fn().mockResolvedValue({ status: 'pending' }),
      usage: jest.fn().mockResolvedValue({ enabled: true }),
    };
    const responses = { success: jest.fn((data: unknown, message: string) => ({ data, message })) };
    const controller = new PaymentAiController(query as never, responses as never);
    expect(await controller.detail('order_payment:1')).toMatchObject({ data: { status: 'read' } });
    expect(await controller.reanalyze('order_payment:1', { confirm: true })).toMatchObject({ data: { status: 'pending' } });
    expect(query.reanalyze).toHaveBeenCalledWith('order_payment:1', true);
    expect(await controller.usage()).toMatchObject({ data: { enabled: true } });
  });
});
