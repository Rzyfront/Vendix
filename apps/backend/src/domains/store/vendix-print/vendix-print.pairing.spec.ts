import { ExecutionContext } from '@nestjs/common';
import { firstValueFrom, take, toArray } from 'rxjs';
import { buildVendixPrint, inStore } from '../../../testing/vendix-print.fixture';
import { ApiKeyFailureLimiter } from '../integrations/api-keys/api-key-failure-limiter';
import { SseBusModule } from '../../../common/sse-bus/sse-bus.module';
import { PrintAgentGuard } from './print-agent.guard';
import { PrintAgentHubService } from './services/print-agent-hub.service';
import { VendixPrintModule } from './vendix-print.module';

/** Como dueño, quiero vincular el PC con un código y poder desvincularlo. */
const STORE = 1;
const PC = { installation_id: '0123456789abcdef', name: 'PC caja' };

describe('Vendix Print — vinculación y token del equipo', () => {
  let t: ReturnType<typeof buildVendixPrint>;
  let guard: PrintAgentGuard;

  beforeEach(() => {
    t = buildVendixPrint();
    guard = new PrintAgentGuard(t.db.client(false), new ApiKeyFailureLimiter());
  });

  const newCode = async (storeId = STORE) =>
    (await inStore(storeId, () => t.agents.createPairingCode(), 9)).code;
  const enter = async (authorization?: string) => {
    const req: any = { headers: { authorization }, ip: '10.0.0.1', query: {}, socket: {} };
    const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as ExecutionContext;
    await guard.canActivate(ctx);
    return req;
  };
  const invalid = { errorCode: 'VENDIX_PRINT_CODE_INVALID_001' };
  const unauthorized = { errorCode: 'VENDIX_PRINT_AGENT_UNAUTHORIZED_001' };

  it('el código vincula el PC a la tienda que lo generó; el token no queda guardado', async () => {
    const code = await newCode();
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    const linked = await t.agents.pair({ ...PC, code: ` ${code.toLowerCase()} ` });
    expect(linked).toMatchObject({ name: 'PC caja', store_name: 'Tienda 1' });
    // La pantalla que muestra el código se entera de que ya se usó.
    expect(t.push).toHaveBeenCalledWith(STORE, {
      type: 'print_agent.updated',
      data: { id: linked.agent_id, linked: true },
    });
    expect(JSON.stringify(t.db.rows('print_agents'))).not.toContain(linked.token);
    expect([...t.redis.values.keys()].join()).not.toContain(code.replace('-', ''));

    const req = await enter(`Bearer ${linked.token}`);
    expect(req.printAgent).toEqual({ id: linked.agent_id, store_id: STORE });
    // Un equipo no es una persona: sin usuario, roles ni permisos.
    expect(req.user).toMatchObject({ store_id: STORE, roles: [], permissions: [], is_super_admin: false });
    expect(req.user.id ?? req.user.user_id).toBeUndefined();
  });

  it('la duración del código va en segundos, no como hora del servidor', async () => {
    expect(await inStore(STORE, () => t.agents.createPairingCode())).toEqual({
      code: expect.any(String), expires_in_seconds: 600,
    });
  });

  it('el código sirve una sola vez, también con dos canjes a la vez', async () => {
    const code = await newCode();
    const results = await Promise.allSettled([
      t.agents.pair({ ...PC, code }),
      t.agents.pair({ ...PC, installation_id: 'fedcba9876543210', code }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await expect(t.agents.pair({ ...PC, code })).rejects.toMatchObject(invalid);
  });

  it.each(['', 'ABCD', 'ABCD-234!', 'ABCD-2345'])('código «%s» no vincula', async (code) => {
    await expect(t.agents.pair({ ...PC, code })).rejects.toMatchObject(invalid);
    expect(t.db.rows('print_agents')).toEqual([]);
  });

  it('volver a vincular el mismo PC conserva sus impresoras y anula el token anterior', async () => {
    const first = await t.agents.pair({ ...PC, code: await newCode() });
    await inStore(STORE, () =>
      t.agents.syncPrinters(first.agent_id, {
        printers: [{ key: 'EPSON', name: 'EPSON', connection: 'windows' }],
      }),
    );
    const second = await t.agents.pair({ ...PC, code: await newCode() });
    expect(second.agent_id).toBe(first.agent_id);
    expect(t.db.rows('print_printers')).toHaveLength(1);
    await expect(enter(`Bearer ${first.token}`)).rejects.toMatchObject(unauthorized);
    await expect(enter(`Bearer ${second.token}`)).resolves.toBeDefined();
  });

  it('el mismo PC en otra tienda es otro equipo', async () => {
    const a = await t.agents.pair({ ...PC, code: await newCode(1) });
    const b = await t.agents.pair({ ...PC, code: await newCode(2) });
    expect(b.agent_id).not.toBe(a.agent_id);
    expect((await enter(`Bearer ${a.token}`)).printAgent.store_id).toBe(1);
    expect((await enter(`Bearer ${b.token}`)).printAgent.store_id).toBe(2);
  });

  it('desvinculado, el token deja de servir al instante', async () => {
    const { token, agent_id } = await t.agents.pair({ ...PC, code: await newCode() });
    await expect(inStore(2, () => t.agents.revokeAgent(agent_id))).rejects.toMatchObject({
      errorCode: 'VENDIX_PRINT_AGENT_NOT_FOUND_001',
    });
    await expect(enter(`Bearer ${token}`)).resolves.toBeDefined();
    await inStore(STORE, () => t.agents.revokeAgent(agent_id));
    await expect(enter(`Bearer ${token}`)).rejects.toMatchObject(unauthorized);
  });

  it('sin token, con un JWT o adivinando: rechazado y luego bloqueado', async () => {
    for (const header of [undefined, 'Bearer eyJhbGciOi.x.y', `Bearer vdxp_${'a'.repeat(43)}`]) {
      await expect(enter(header)).rejects.toMatchObject(unauthorized);
    }
    for (let i = 0; i < 17; i++) await enter().catch(() => undefined);
    await expect(enter()).rejects.toMatchObject({ errorCode: 'VENDIX_PRINT_RATE_LIMITED_001' });
  });

  it('un equipo mal configurado no frena a los demás de la misma conexión', async () => {
    const { token } = await t.agents.pair({ ...PC, code: await newCode() });
    for (let i = 0; i < 25; i++) await enter().catch(() => undefined);
    await expect(enter()).rejects.toMatchObject({ errorCode: 'VENDIX_PRINT_RATE_LIMITED_001' });
    await expect(enter(`Bearer ${token}`)).resolves.toBeDefined();
  });

  it('impresoras: la app no pisa el nombre ni el papel de Vendix y nunca borra', async () => {
    const { agent_id } = await t.agents.pair({ ...PC, code: await newCode() });
    const sync = (...keys: string[]) =>
      inStore(STORE, () =>
        t.agents.syncPrinters(agent_id, {
          printers: keys.map((key) => ({ key, name: key, connection: 'windows', paper_width_mm: 80 })),
        }),
      );
    const [first] = await sync('A', 'B');
    await inStore(STORE, () => t.agents.updatePrinter(first.id, { name: 'Cocina', paper_width_mm: 58 }));
    await sync('A');
    expect(t.db.rows('print_printers')).toMatchObject([
      { printer_key: 'A', name: 'Cocina', paper_width_mm: 58, is_available: true },
      { printer_key: 'B', is_available: false },
    ]);
  });

  it('el equipo aparece desconectado cuando deja de reportarse', async () => {
    const { agent_id } = await t.agents.pair({ ...PC, code: await newCode() });
    const online = async () => (await inStore(STORE, () => t.agents.listAgents()))[0].is_online;
    expect(await online()).toBe(true);
    t.db.rows('print_agents')[0].last_seen_at = new Date(Date.now() - 3 * 60_000);
    expect(await online()).toBe(false);
    await inStore(STORE, () => t.agents.heartbeat(agent_id, {}));
    expect(await online()).toBe(true);
  });

  it('los avisos llegan aunque el PC o la pantalla estén conectados a otro proceso', () => {
    const handlers: [string, (data: unknown) => void][] = [];
    const bus: any = {
      register: (channel: string, handler: (data: unknown) => void) => handlers.push([channel, handler]),
      publish: (channel: string, data: unknown) =>
        handlers.filter(([c]) => c === channel).slice(1).forEach(([, handler]) => handler(data)),
    };
    const [worker, api] = [new PrintAgentHubService(bus), new PrintAgentHubService(bus)];
    const seen: unknown[] = [];
    const subs = [api.stream(5), api.panelStream(STORE, () => true), api.panelStream(2, () => true)].map(
      (stream) => stream.subscribe((e) => seen.push((e.data as { type: string }).type)),
    );
    worker.notify(5, 'config');
    worker.notifyPanel(STORE, { type: 'print_agent.updated', data: { id: 5 } });
    subs.forEach((s) => s.unsubscribe());
    expect(seen).toEqual(['jobs', 'config', 'print_agent.updated']);
    expect(Reflect.getMetadata('imports', VendixPrintModule)).toContain(SseBusModule);
  });

  it('conexión en vivo: arranca pidiendo pendientes, solo lleva avisos propios y cierra al desvincular', async () => {
    const received = firstValueFrom(t.hub.stream(5).pipe(take(10), toArray()));
    t.hub.notify(6, 'jobs');
    t.hub.notify(5, 'config');
    t.hub.notify(5, 'revoked');
    t.hub.notify(5, 'jobs');
    expect((await received).map((e) => e.data)).toEqual([
      { type: 'jobs' }, { type: 'config' }, { type: 'revoked' },
    ]);
  });
});
