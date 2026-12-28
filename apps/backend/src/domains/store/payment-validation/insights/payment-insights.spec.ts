import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { createPaymentInsightsTools } from '../../../../ai-engine/tools/domains/payment-insights.tools';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { BlockedAttemptsNoticeListener, attemptsAreRising } from './blocked-attempts-notice.listener';
import { BlockedAttemptsReader } from './blocked-attempts.reader';
import { groupReceipts } from './blocked-receipts.util';
import { previousDays, resolveInsightsRange } from './insights-range.util';
import { PaymentInsightsQueryDto } from './payment-insights-query.dto';
import { PaymentInsightsScopeService } from './payment-insights-scope.service';
import { bankOf, exportTotalLabel } from './payment-insights.service';

const TZ = 'America/Bogota';

describe('Plata protegida · periodo y comparación (QUI-1463)', () => {
  it.each([
    ['un día con el anterior', '2026-12-10', '2026-12-10', '2026-12-09', '2026-12-09', 'previous_day'],
    ['el mes a la mitad con los mismos días', '2026-12-01', '2026-12-10', '2026-11-01', '2026-11-10', 'previous_month'],
    ['un mes completo con el mes completo', '2026-11-01', '2026-11-30', '2026-10-01', '2026-10-31', 'previous_month'],
    ['30 días de marzo con febrero, que es más corto', '2026-03-01', '2026-03-30', '2026-02-01', '2026-02-28', 'previous_month'],
    ['una semana con la semana anterior', '2026-12-08', '2026-12-14', '2026-12-01', '2026-12-07', 'previous_period'],
  ])('compara %s', (_name, from, to, previousFrom, previousTo, compared) => {
    expect(previousDays(from, to)).toEqual({ from: previousFrom, to: previousTo, compared_to: compared });
  });

  it('sin fechas toma el mes en curso de la tienda y corta el anterior a la misma hora', () => {
    // 10 de diciembre, 10:00 en Bogotá.
    const range = resolveInsightsRange({}, TZ, new Date('2026-12-10T15:00:00.000Z'));
    expect(range.start.toISOString()).toBe('2026-12-01T05:00:00.000Z');
    expect(range.previous_start.toISOString()).toBe('2026-11-01T05:00:00.000Z');
    expect(Math.abs(range.previous_end.getTime() - Date.parse('2026-11-10T15:00:00.000Z'))).toBeLessThan(1000);
  });

  it('rechaza un rango al revés, y acepta un solo día', () => {
    const errors = (date_from: string, date_to: string) =>
      validateSync(plainToInstance(PaymentInsightsQueryDto, { date_from, date_to })).map((error) => error.property);
    expect(errors('2026-12-10', '2026-12-01')).toEqual(['date_from']);
    expect(errors('2026-12-10', '2026-12-10')).toEqual([]);
  });

  it('de noche sigue siendo el mismo día de la tienda', () => {
    const range = resolveInsightsRange({}, TZ, new Date('2027-01-01T03:00:00.000Z'));
    expect(range.start.toISOString()).toBe('2026-12-01T05:00:00.000Z');
  });
});

describe('Plata protegida · bancos', () => {
  it('el mismo banco escrito distinto es uno solo', () => {
    expect(bankOf('NEQUI').key).toBe(bankOf('Nequi').key);
    expect(bankOf('bancolombia')).toEqual(bankOf('Bancolombia S.A.'));
  });

  it('sin banco conocido lo dice', () => {
    expect(bankOf(null)).toEqual({ key: 'none', name: 'Sin banco' });
    expect(bankOf('  Cooperativa Inventada ')).toEqual({ key: 'cooperativa inventada', name: 'Cooperativa Inventada' });
  });
});

describe('Plata protegida · archivo', () => {
  it('si no caben todas las filas, el total dice de cuántos pagos es', () => {
    expect(exportTotalLabel({ data: [1, 2], total: 2 })).toBe('Total');
    expect(exportTotalLabel({ data: [1, 2], total: 7 })).toBe('Total de 7 (aquí salen 2)');
  });
});

describe('Plata protegida · sedes que ve cada persona', () => {
  const role = (store_id: number | null, name: string, canView: boolean) => ({
    store_id,
    roles: { name, role_permissions: canView ? [{ id: 1 }] : [] },
  });
  const scope = (roles: unknown[], linked: number[]) => {
    const stores = [
      { id: 1, name: 'Centro' },
      { id: 2, name: 'Norte' },
      { id: 3, name: 'Sur' },
    ];
    const db = {
      stores: {
        findMany: jest.fn(({ where }) => Promise.resolve(where.id ? stores.filter((s) => s.id === where.id) : stores)),
      },
      user_roles: { findMany: jest.fn().mockResolvedValue(roles) },
      store_users: { findMany: jest.fn().mockResolvedValue(linked.map((store_id) => ({ store_id }))) },
    };
    return new PaymentInsightsScopeService({ withoutScope: () => db } as never);
  };
  const as = <T>(fn: () => Promise<T>, extra: Record<string, unknown> = {}) =>
    RequestContextService.runIsolated(
      { store_id: 1, organization_id: 9, user_id: 5, is_super_admin: false, is_owner: false, ...extra } as never,
      fn,
    );
  const ids = (result: { stores: { id: number }[] }) => result.stores.map((store) => store.id);

  it('el dueño ve todas', async () => {
    expect(ids(await as(() => scope([role(null, 'owner', true)], []).allowedStores()))).toEqual([1, 2, 3]);
  });

  it('un gerente ve la suya y las que también administra', async () => {
    const service = scope([role(1, 'manager', true), role(2, 'manager', true), role(3, 'cashier', false)], [1, 2, 3]);
    expect(ids(await as(() => service.allowedStores()))).toEqual([1, 2]);
  });

  it('el permiso sin acceso a la sede no alcanza', async () => {
    expect(ids(await as(() => scope([role(null, 'manager', true)], [1]).allowedStores()))).toEqual([1]);
  });

  it('una llave de API solo ve su tienda', async () => {
    const service = scope([role(null, 'owner', true)], []);
    expect(ids(await as(() => service.allowedStores(), { auth_source: 'api_key' }))).toEqual([1]);
  });

  it('rechaza una sede ajena aunque venga con una propia', async () => {
    const service = scope([role(1, 'manager', true)], [1]);
    await expect(as(() => service.resolve([1, 2]))).rejects.toMatchObject({ errorCode: 'PAYVAL_INSIGHTS_STORE_DENIED' });
  });
});

describe('Plata protegida · intentos frenados', () => {
  it('sin la tabla todavía, no hay intentos y no falla', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([{ attempts: false, checks: false }]);
    const reader = new BlockedAttemptsReader({ withoutScope: () => ({ $queryRaw }) } as never);
    expect(await reader.list(1, new Date(0), new Date())).toEqual([]);
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });

  it.each([
    [2, 0, false],
    [3, 0, true],
    [3, 7, true],
    [3, 14, false],
    [5, 14, true],
  ])('%i hoy con %i en la semana: sube = %s', (today, week, rising) => {
    expect(attemptsAreRising(today, week)).toBe(rising);
  });

  const listener = (admins: number[], claimed: 'OK' | null, today = 3, extra: (i: number) => Record<string, unknown> = () => ({})) => {
    const notifications = { sendToUsers: jest.fn().mockResolvedValue([]) };
    const redis = { set: jest.fn().mockResolvedValue(claimed), del: jest.fn() };
    const db = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
      stores: { findUnique: jest.fn().mockResolvedValue({ name: 'Centro' }), findFirst: jest.fn().mockResolvedValue(null) },
    };
    const rows = Array.from({ length: today }, (_, i) => ({ id: i + 1, store_id: 1, reason: 'no_bank_notice', amount: 10_000, occurred_at: new Date(), ...extra(i) }));
    const service = new BlockedAttemptsNoticeListener(
      { withoutScope: () => db } as never,
      { list: jest.fn().mockResolvedValue(rows) } as never,
      notifications as never,
      { adminUserIds: jest.fn().mockResolvedValue(admins) } as never,
      redis as never,
    );
    return { service, notifications, redis };
  };

  it('avisa a los administradores sin acusar a nadie', async () => {
    const { service, notifications } = listener([7], 'OK');
    await service.onAttemptBlocked({ store_id: 1 });
    expect(notifications.sendToUsers).toHaveBeenCalledTimes(1);
    const [store, users, , title, body, data] = notifications.sendToUsers.mock.calls[0];
    expect([store, users]).toEqual([1, [7]]);
    expect(`${title} ${body}`).toContain('frenaron');
    expect(`${title} ${body}`).not.toMatch(/fraude|robo|sospech/i);
    expect(data).toMatchObject({ flow_variant: 'attempts_rising', route: '/admin/payments/protected' });
  });

  it('tres motivos del mismo comprobante no son una subida', async () => {
    const { service, notifications } = listener([7], 'OK', 3, () => ({ receipt_sha256: 'a' }));
    await service.onAttemptBlocked({ store_id: 1 });
    expect(notifications.sendToUsers).not.toHaveBeenCalled();
  });

  it('la misma foto en tres ventas sí es una subida, con la plata de las tres', async () => {
    const { service, notifications } = listener([7], 'OK', 3, (i) => ({
      reason: 'already_used', receipt_sha256: 'a', payment_ref: `order_payment:${i + 1}`,
    }));
    await service.onAttemptBlocked({ store_id: 1 });
    expect(notifications.sendToUsers).toHaveBeenCalledTimes(1);
    expect(notifications.sendToUsers.mock.calls[0][4]).toContain('3 pagos por transferencia hoy, por $30.000');
  });

  const row = (id: number, reason: string, extra: Record<string, unknown> = {}) => ({
    id, store_id: 1, reason, amount: 100_000, notice_amount: null, payment_ref: null, cashier_id: 5, check_id: null, receipt_sha256: null,
    occurred_at: new Date(id * 1000), ...extra,
  });

  it('la misma foto en tres ventas son tres intentos; lo preguntado sin venta no suma otro', () => {
    const photo = { receipt_sha256: 'a' };
    const groups = groupReceipts([
      row(1, 'edit_signals', { ...photo, check_id: 5 }),
      row(2, 'already_used', { ...photo, check_id: 5, payment_ref: 'order_payment:7' }),
      row(3, 'already_used', { ...photo, check_id: 6, payment_ref: 'order_payment:8' }),
      // La misma consulta movida a otra venta.
      row(4, 'already_used', { ...photo, check_id: 6, payment_ref: 'order_payment:9' }),
      // Otra consulta de la misma foto, sin venta.
      row(5, 'no_bank_notice', { ...photo, check_id: 8 }),
    ] as never[]) as Array<{ id: number; amount: number; also: string[] }>;
    expect(groups.map(({ id }) => id).sort()).toEqual([2, 3, 4]);
    expect(groups.reduce((sum, { amount }) => sum + amount, 0)).toBe(300_000);
    expect(groups.find(({ id }) => id === 2)?.also).toEqual(['no_bank_notice', 'edit_signals']);
  });

  it('la misma foto preguntada varias veces sin venta es un solo intento', () => {
    const groups = groupReceipts([
      row(1, 'edit_signals', { receipt_sha256: 'a', check_id: 5 }),
      row(2, 'no_bank_notice', { receipt_sha256: 'a', check_id: 6 }),
    ] as never[]);
    expect(groups).toHaveLength(1);
  });

  it('el intento muestra su venta aunque el motivo principal se haya guardado sin ella', () => {
    const groups = groupReceipts([
      row(1, 'no_bank_notice', { receipt_sha256: 'a' }),
      row(2, 'edit_signals', { receipt_sha256: 'a', payment_ref: 'order_payment:9' }),
    ] as never[]) as unknown[];
    expect(groups).toEqual([expect.objectContaining({ id: 1, payment_ref: 'order_payment:9', also: ['edit_signals'] })]);
  });

  it('la persona es la de la venta y el valor del banco no se pierde', () => {
    const groups = groupReceipts([
      // La administradora (9) preguntó sin venta; la venta es de la cajera (4).
      row(1, 'no_bank_notice', { receipt_sha256: 'a', cashier_id: 9 }),
      row(2, 'amount_mismatch', { receipt_sha256: 'a', payment_ref: 'order_payment:9', cashier_id: 4, notice_amount: 80_000 }),
    ] as never[]) as unknown[];
    expect(groups).toEqual([expect.objectContaining({ id: 1, cashier_id: 4, notice_amount: 80_000 })]);
  });

  it('un comprobante con varios motivos cuenta una vez, por huella, consulta o pago', () => {
    const groups = groupReceipts([
      row(1, 'edit_signals', { check_id: 5, receipt_sha256: 'a' }),
      row(2, 'no_bank_notice', { check_id: 5, receipt_sha256: 'a', payment_ref: 'order_payment:9' }),
      // El mismo pago, preguntado otra vez con otra foto.
      row(3, 'edit_signals', { check_id: 6, receipt_sha256: 'b', payment_ref: 'order_payment:9' }),
      // Otra sede con la misma huella, y uno sin nada en común.
      row(4, 'edit_signals', { store_id: 2, receipt_sha256: 'a' }),
      row(5, 'amount_mismatch', { check_id: 7, amount: 20_000 }),
    ] as never[]) as Array<{ id: number; amount: number; also: string[] }>;
    expect(groups.map(({ id, amount, also }) => [id, amount, also])).toEqual([
      [2, 100_000, ['edit_signals']],
      [4, 100_000, []],
      [5, 20_000, []],
    ]);
  });

  it('una sola vez al día, y nunca sin administradores', async () => {
    const repeated = listener([7], null);
    await repeated.service.onAttemptBlocked({ store_id: 1 });
    expect(repeated.notifications.sendToUsers).not.toHaveBeenCalled();
    const alone = listener([], 'OK');
    await alone.service.onAttemptBlocked({ store_id: 1 });
    expect(alone.notifications.sendToUsers).not.toHaveBeenCalled();
    expect(alone.redis.set).not.toHaveBeenCalled();
  });

  it('si el aviso no sale, el siguiente intento vuelve a probar', async () => {
    const { service, notifications, redis } = listener([7], 'OK');
    notifications.sendToUsers.mockRejectedValue(new Error('sin red'));
    await service.onAttemptBlocked({ store_id: 1 });
    expect(redis.del).toHaveBeenCalledTimes(1);
  });
});

describe('Plata protegida · Vex', () => {
  const overview = {
    timezone: TZ,
    stores: [{ id: 1, name: 'Centro' }, { id: 2, name: 'Norte' }],
    selected_store_ids: [1],
    confirmed: { amount: 90_000, count: 3, refunded_count: 0, growth_pct: null, compared_to: 'previous_day' },
    blocked: { amount: 20_000, count: 1 },
    confirm_time: { average_seconds: 6, count: 3 },
    pending: { amount: 0, count: 0, oldest_at: null },
    reasons: [{ reason: 'already_used', amount: 20_000, count: 1 }],
    banks: [{ ...bankOf('nequi'), amount: 50_000, count: 2 }],
  };
  const attempt = {
    kind: 'blocked', at: '2026-12-11T01:30:00.000Z', amount: 20_000, reason: 'already_used', also: ['edit_signals'], store_name: 'Centro',
    register: 'Caja 2', notice_amount: null, sale: { label: 'Mesa 7' }, used_in: { label: 'Mesa 4' },
  };
  const insights = {
    overview: jest.fn().mockResolvedValue(overview),
    items: jest.fn().mockResolvedValue({ data: [attempt] }),
  };
  const [tool] = createPaymentInsightsTools({ insights } as never);
  const ask = async (args: Record<string, unknown>) => JSON.parse((await tool.handler!(args, { store_id: 1 } as never)) as string);

  beforeEach(() => jest.clearAllMocks());

  it('«¿cuánto entró hoy por Nequi?»', async () => {
    const answer = await ask({ date_from: '2026-12-10', date_to: '2026-12-10', bank: 'nequi' });
    expect(answer.banco_pedido).toMatchObject({ valor: 50_000, pagos: 2 });
    expect(answer.alcance).toContain('No incluyen las cobradas en caja');
    expect(insights.overview).toHaveBeenCalledWith({ date_from: '2026-12-10', date_to: '2026-12-10', store_ids: [1] });
  });

  it('«¿qué pagos se frenaron?» trae las dos ventas, en la hora de la tienda', async () => {
    const answer = await ask({});
    expect(answer.pagos_frenados).toEqual([
      expect.objectContaining({ motivo: 'el comprobante ya se había usado; la imagen tiene señales de edición', venta: 'Mesa 7', ya_usado_en: 'Mesa 4', cuando: '2026-12-10 20:30' }),
    ]);
    expect(JSON.stringify(answer)).not.toMatch(/fraude/i);
  });

  it('con más frenados de los que muestra, lo dice', async () => {
    expect(await ask({})).not.toHaveProperty('lista_parcial');
    insights.items.mockResolvedValueOnce({ data: [attempt], total: 40 });
    expect((await ask({})).lista_parcial).toContain('los 1 más recientes de 40');
  });

  it('exige el permiso de ver pagos y una fecha válida', async () => {
    expect(tool.requiredPermissions).toEqual(['store:payments:view']);
    expect(await ask({ date_from: 'ayer' })).toHaveProperty('error');
    expect(await ask({ date_from: '2026-12-10', date_to: '2026-12-01' })).toHaveProperty('error');
    expect(insights.overview).not.toHaveBeenCalled();
  });
});
