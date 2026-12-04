import { Reflector } from '@nestjs/core';
import { VendixHttpException } from '../errors/vendix-http.exception';
import {
  PROCESS_READY_KEY,
  ProcessReadinessGuard,
  RequireProcessReady,
} from './process-readiness.guard';

/** F1 · T1.0 (F1-R2, F1-R9): 422 FISCAL_PROCESS_NOT_READY con `missing`, o pasa. */
describe('ProcessReadinessGuard (F1 T1.0)', () => {
  class TestController {
    @RequireProcessReady('manual_journal_entry')
    create() {}
    list() {}
  }

  function context(handler: keyof TestController, request: any) {
    return {
      getHandler: () => TestController.prototype[handler],
      getClass: () => TestController,
      switchToHttp: () => ({ getRequest: () => request }),
    } as any;
  }

  function build(result: any) {
    const readiness = { isProcessReady: jest.fn().mockResolvedValue(result) };
    return {
      guard: new ProcessReadinessGuard(new Reflector(), readiness as any),
      readiness,
    };
  }

  const request = {
    user: { organization_id: 1, store_id: 70 },
    body: { entry_date: '2026-03-15' },
  };

  it('el decorador guarda el proceso en la metadata del handler', () => {
    expect(
      Reflect.getMetadata(PROCESS_READY_KEY, TestController.prototype.create),
    ).toBe('manual_journal_entry');
  });

  it('sin decorador pasa sin consultar', async () => {
    const { guard, readiness } = build({ ready: false, missing: [] });
    await expect(guard.canActivate(context('list', request))).resolves.toBe(
      true,
    );
    expect(readiness.isProcessReady).not.toHaveBeenCalled();
  });

  it('listo → pasa, con organización, tienda y fecha del cuerpo', async () => {
    const { guard, readiness } = build({
      ready: true,
      action_label: 'x',
      missing: [],
    });
    await expect(guard.canActivate(context('create', request))).resolves.toBe(
      true,
    );
    expect(readiness.isProcessReady).toHaveBeenCalledWith(
      'manual_journal_entry',
      {
        organization_id: 1,
        store_id: 70,
        date: new Date('2026-03-15'),
      },
    );
  });

  it('falta algo → 422 FISCAL_PROCESS_NOT_READY con la lista missing', async () => {
    const missing = [
      {
        code: 'CHART_OF_ACCOUNTS',
        message: 'Carga el plan de cuentas.',
        action_route: '/admin/accounting/chart-of-accounts',
      },
    ];
    const { guard } = build({
      ready: false,
      action_label: 'registrar un asiento manual',
      missing,
    });
    const error = await guard
      .canActivate(context('create', request))
      .catch((e) => e);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.getStatus()).toBe(422);
    const body = error.getResponse();
    expect(body.error_code ?? body.code).toBe('FISCAL_PROCESS_NOT_READY');
    expect(body.details.missing).toEqual(missing);
    expect(error.message).toBe(
      'Para registrar un asiento manual te falta: Carga el plan de cuentas.',
    );
  });

  it('sin organización en la petición pasa (el servicio responde como hoy)', async () => {
    const { guard, readiness } = build({ ready: false, missing: [] });
    await expect(
      guard.canActivate(context('create', { body: {} })),
    ).resolves.toBe(true);
    expect(readiness.isProcessReady).not.toHaveBeenCalled();
  });
});
