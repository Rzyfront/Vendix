import { Reflector } from '@nestjs/core';
import { ModuleFlowGuard, RequireModuleFlow } from './module-flow.guard';

/**
 * F1 · T1.1 (F1-R1, F1-R3): la lógica de la guarda no cambia. Sin decorador
 * pasa; con decorador y el área INACTIVE → 403 FISCAL_AREA_INACTIVE.
 */
describe('ModuleFlowGuard (F1)', () => {
  class TestController {
    @RequireModuleFlow('invoicing')
    send() {}
    list() {}
  }

  const ctx = (handler: keyof TestController) =>
    ({
      getHandler: () => TestController.prototype[handler],
      getClass: () => TestController,
      switchToHttp: () => ({
        getRequest: () => ({ user: { organization_id: 1, store_id: 70 } }),
      }),
    }) as any;

  const build = (enabled: boolean) => {
    const gate = { isAreaEnabled: jest.fn().mockResolvedValue(enabled) };
    return { guard: new ModuleFlowGuard(new Reflector(), gate as any), gate };
  };

  it('sin decorador pasa sin consultar el área', async () => {
    const { guard, gate } = build(false);
    await expect(guard.canActivate(ctx('list'))).resolves.toBe(true);
    expect(gate.isAreaEnabled).not.toHaveBeenCalled();
  });

  it('con decorador y área INACTIVE → 403 FISCAL_AREA_INACTIVE con el nombre del área', async () => {
    const { guard } = build(false);
    const error = await guard.canActivate(ctx('send')).catch((e) => e);
    expect(error.getStatus()).toBe(403);
    const body = error.getResponse();
    expect(body.error_code ?? body.code).toBe('FISCAL_AREA_INACTIVE');
    expect(error.message).toContain('Facturación');
  });

  it('con decorador y área activa pasa', async () => {
    const { guard } = build(true);
    await expect(guard.canActivate(ctx('send'))).resolves.toBe(true);
  });
});
