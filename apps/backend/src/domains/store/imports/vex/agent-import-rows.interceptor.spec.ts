import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import type { VendixHttpException } from '@common/errors';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { AgentImportCounterService } from './agent-import-counter.service';
import { AgentImportGuard } from './agent-import.guard';
import { AgentImportRowsInterceptor, type AgentImportRowsBody } from './agent-import-rows.interceptor';
import { MemoryAgentImportRedis } from './testing/agent-import-redis.double';

/** u5-12a (§10.3): the synchronous loads reserve before writing and keep what they wrote. */
class Routes {
  @AgentImportGuard('rows', { context: 'customers' })
  apply(): void {}
}

function setup(requested?: number) {
  const counter = new AgentImportCounterService(new MemoryAgentImportRedis() as never);
  const source = requested === undefined ? undefined : { requestedRows: jest.fn(async () => requested) };
  const interceptor = new AgentImportRowsInterceptor(counter, new Reflector(), source);
  const call = (handler: CallHandler['handle'], body: AgentImportRowsBody = {}, headers: Record<string, string> = AGENT) =>
    RequestContextService.runIsolated({ store_id: 1, is_super_admin: false, is_owner: false } as never, async () => {
      const context = {
        switchToHttp: () => ({ getRequest: () => ({ headers, body }) }),
        getHandler: () => Routes.prototype.apply,
      } as unknown as ExecutionContext;
      return lastValueFrom(await interceptor.intercept(context, { handle: handler }));
    });
  return { counter, call };
}
const AGENT = { 'x-vendix-agent': 'vex', 'x-vendix-conversation': '77' };
const wrote = (successful: number, more = {}) => jest.fn(() => of({ success: true, data: { successful, ...more } }));

describe('AgentImportRowsInterceptor', () => {
  useImportScope();

  it('reserva, y deja las filas que la ruta dice haber escrito', async () => {
    const { counter, call } = setup(300);
    expect(await call(wrote(280))).toMatchObject({ data: { successful: 280 } });
    expect(await counter.used(1, 77)).toBe(280);
  });

  it('si no cabe → 409 con el enlace, y la ruta no llega a escribir', async () => {
    const { counter, call } = setup(300);
    await call(wrote(300));
    const handler = wrote(300);
    const error = (await call(handler).catch((e: unknown) => e)) as VendixHttpException;
    expect(error.getStatus()).toBe(409);
    expect(error.getResponse()).toMatchObject({
      error_code: 'IMPORT_VEX_HANDOFF_REQUIRED',
      details: { reason: 'rows', handoff: { context: 'customers', url: '/admin/settings/imports/new?context=customers&from=vex&conversation=77' } },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(await counter.used(1, 77)).toBe(300);
  });

  it('un error de la ruta, o una página que ya estaba contada, devuelven la reserva', async () => {
    const { counter, call } = setup(300);
    await expect(call(() => throwError(() => new Error('falló')))).rejects.toThrow('falló');
    expect(await counter.used(1, 77)).toBe(0);
    await call(wrote(300, { replayed: true }));
    expect(await counter.used(1, 77)).toBe(0);
  });

  it('stock inicial → 409 siempre; sin la sesión a la mano cuenta lo máximo que puede escribir', async () => {
    const { counter, call } = setup();
    const stock = (await call(wrote(1), { initial_load_ack: true }).catch((e: unknown) => e)) as VendixHttpException;
    expect(stock.getResponse()).toMatchObject({ details: { reason: 'stock' } });
    // The validation pipe, which runs later, would read this text as a yes.
    await expect(call(wrote(1), { initial_load_ack: 'true' as never })).rejects.toMatchObject({ errorCode: 'IMPORT_VEX_HANDOFF_REQUIRED' });
    await call(wrote(50), { limit: 100 });
    expect(await counter.used(1, 77)).toBe(50);
    await expect(call(wrote(1))).rejects.toMatchObject({ errorCode: 'IMPORT_VEX_HANDOFF_REQUIRED' });
    // A page over the cap is refused, never counted as 500 and let write the rest.
    const big = wrote(2000);
    await expect(call(big, { limit: 2000 }, { ...AGENT, 'x-vendix-conversation': '78' })).rejects.toMatchObject({ errorCode: 'IMPORT_VEX_HANDOFF_REQUIRED' });
    expect(big).not.toHaveBeenCalled();
  });

  it('la pantalla (sin encabezado) pasa igual, aun con stock inicial', async () => {
    const { counter, call } = setup(900);
    expect(await call(wrote(900), { initial_load_ack: true }, {})).toMatchObject({ data: { successful: 900 } });
    expect(await counter.used(1, 77)).toBe(0);
  });
});

describe('AgentImportRowsInterceptor antes de O5', () => {
  it('la carga vieja sigue igual para el asistente: es la única vía que tiene', async () => {
    const { counter, call } = setup(900);
    expect(await call(wrote(900), { initial_load_ack: true })).toMatchObject({ data: { successful: 900 } });
    expect(await counter.used(1, 77)).toBe(0);
  });
});
