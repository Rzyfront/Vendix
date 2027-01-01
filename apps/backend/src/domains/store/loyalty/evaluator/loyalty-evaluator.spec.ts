import { Logger } from '@nestjs/common';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { LoyaltyPreviewDto } from '../dto/loyalty-sales.dto';
import { LoyaltyBalanceAlert } from '../ledger/loyalty-balance.alert';
import { LoyaltyEvaluateListener } from './loyalty-evaluate.listener';
import { LoyaltyEvaluateProcessor } from './loyalty-evaluate.processor';
import { LoyaltyEvaluateQueue } from './loyalty-evaluate.queue';
import { LoyaltyEvaluatorJob } from './loyalty-evaluator.job';
import { LoyaltyEvaluatorService, SWEEP_WINDOWS } from './loyalty-evaluator.service';

const OPEN = { platform_enabled: true, allowed: true, enabled: true, blocked: false };
const never = () => new Promise<void>(() => undefined);

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('Avisos que vuelven a medir una venta (QUI-1492)', () => {
  const listen = async () => {
    // Nunca terminan: si el cobro los esperara, la prueba se quedaría colgada.
    const evaluator = { wake: jest.fn(never), wakeByPayment: jest.fn(never) };
    const module = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot()],
      providers: [LoyaltyEvaluateListener, { provide: LoyaltyEvaluatorService, useValue: evaluator }],
    }).compile();
    await module.init();
    return { evaluator, events: module.get(EventEmitter2), module };
  };

  it.each([
    'order.paid', 'order.completed', 'order.status_changed', 'order.zero_total_sale', 'payment.received',
    'payment.voided', 'credit_sale.voided', 'credit_sale.reactivated', 'refund.completed',
  ])('%s pide medir la orden y el cobro no la espera', async (name) => {
    const { evaluator, events, module } = await listen();
    await events.emitAsync(name, { store_id: 3, order_id: 7 });
    expect(evaluator.wake.mock.calls).toEqual([[3, { type: 'order', id: 7 }]]);
    await module.close();
  });

  it('los abonos traen la orden como crédito y los separados traen su plan', async () => {
    const { evaluator, events, module } = await listen();
    await events.emitAsync('installment_payment.received', { store_id: 3, credit_id: 8 });
    await events.emitAsync('credit.completed', { store_id: 3, credit_id: 8 });
    await events.emitAsync('layaway.completed', { store_id: 3, plan_id: 9 });
    await events.emitAsync('layaway.cancelled', { store_id: 3, plan_id: 9 });
    expect(evaluator.wake.mock.calls).toEqual([
      [3, { type: 'order', id: 8 }], [3, { type: 'order', id: 8 }],
      [3, { type: 'layaway', id: 9 }], [3, { type: 'layaway', id: 9 }],
    ]);
    await module.close();
  });

  it('verificar, marcar «No llegó» o deshacerlo avisan con el pago; un aviso sin venta se ignora', async () => {
    const { evaluator, events, module } = await listen();
    await events.emitAsync('payment_validation.confirmed', { store_id: 3, payment_ref: 'order_payment:5' });
    await events.emitAsync('payment_validation.collected_changed', { store_id: 3, payment_ref: 'ar_payment:6' });
    await events.emitAsync('payment.received', { store_id: 3 });
    await events.emitAsync('order.paid', undefined);
    expect(evaluator.wakeByPayment.mock.calls).toEqual([[3, 'order_payment:5'], [3, 'ar_payment:6']]);
    expect(evaluator.wake).not.toHaveBeenCalled();
    await module.close();
  });
});

describe('LoyaltyEvaluatorService', () => {
  const build = (switches = OPEN) => {
    const settings = {
      switches: jest.fn().mockResolvedValue(switches),
      platform: jest.fn().mockResolvedValue({ enabled: switches.platform_enabled }),
      openStores: jest.fn().mockResolvedValue([]),
    };
    const prisma = { $queryRaw: jest.fn(), withoutScope: jest.fn() };
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    const ledger = { expire: jest.fn(), evaluate: jest.fn() };
    const alert = { report: jest.fn(), late: jest.fn(), caughtUp: jest.fn() };
    const service = new LoyaltyEvaluatorService(
      prisma as never, settings as never, ledger as never, queue as never, alert as never,
    );
    return { service, prisma, settings, queue, ledger, alert };
  };

  it.each([
    ['Vendix la tiene apagada', { ...OPEN, platform_enabled: false }],
    ['la tienda no está permitida', { ...OPEN, allowed: false }],
    ['la tienda la tiene apagada', { ...OPEN, enabled: false }],
    ['Vendix la bloqueó', { ...OPEN, blocked: true }],
  ])('no encola nada si %s', async (_why, switches) => {
    const { service, queue, prisma } = build(switches);
    await service.wake(3, { type: 'order', id: 7 });
    await service.wakeByPayment(3, 'order_payment:5');
    expect(queue.add).not.toHaveBeenCalled();
    expect(prisma.withoutScope).not.toHaveBeenCalled();
  });

  it('apagada en Vendix, los avisos de un cobro no leen la base cada vez; al minuto vuelve a mirar', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { service, settings, queue } = build({ ...OPEN, platform_enabled: false });
    await Promise.all([1, 2, 3].map((id) => service.wake(3, { type: 'order', id })));
    await service.wakeByPayment(3, 'order_payment:5');
    expect(settings.platform).toHaveBeenCalledTimes(1);
    expect(settings.switches).not.toHaveBeenCalled();

    settings.platform.mockRejectedValueOnce(new Error('base caída')).mockResolvedValue({ enabled: true });
    settings.switches.mockResolvedValue(OPEN);
    clock.mockReturnValue(1_060_000);
    await service.wake(3, { type: 'order', id: 4 });
    expect(queue.add).not.toHaveBeenCalled();
    await service.wake(3, { type: 'order', id: 5 });
    expect(queue.add).toHaveBeenCalledWith([{ type: 'order', id: 5 }]);
  });

  it('apagada en Vendix, las tareas de cada noche no miran ninguna tabla', async () => {
    const { service, prisma, queue, ledger, alert } = build({ ...OPEN, platform_enabled: false });
    expect(await service.sweep(SWEEP_WINDOWS.nightly)).toBe(0);
    expect(await service.watchLate()).toBe(0);
    expect(await service.expireDue()).toBe(0);
    expect(await service.checkBalances()).toBe(0);
    for (const mock of [prisma.$queryRaw, queue.add, ledger.expire, alert.report, alert.late]) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it('si la cola o la base fallan, quien cobró no se entera', async () => {
    const down = build();
    down.queue.add.mockRejectedValue(new Error('Redis caído'));
    await expect(down.service.wake(3, { type: 'order', id: 7 })).resolves.toBeUndefined();
    const blind = build();
    blind.settings.switches.mockRejectedValue(new Error('base caída'));
    await expect(blind.service.wakeByPayment(3, 'order_payment:5')).resolves.toBeUndefined();
  });

  it('una tarjeta que falla al vencer no detiene a las demás', async () => {
    const { service, prisma, ledger } = build();
    prisma.$queryRaw.mockResolvedValue([{ id: 1 }, { id: 2 }]);
    ledger.expire.mockRejectedValueOnce(new Error('ocupada'));
    await service.expireDue();
    expect(ledger.expire.mock.calls.map(([id]) => id)).toEqual([1, 2]);
  });

  it('avisa el atraso si sigue en la siguiente vuelta, y lo cierra cuando pasa', async () => {
    const { service, prisma, settings, alert } = build();
    settings.openStores.mockResolvedValue([3]);
    const LATE = [{ source_type: 'order', source_id: 7 }];
    prisma.$queryRaw.mockResolvedValueOnce(LATE).mockResolvedValueOnce(LATE).mockResolvedValue([]);
    await service.watchLate();
    expect(alert.late).not.toHaveBeenCalled();
    await service.watchLate();
    expect(alert.late.mock.calls).toEqual([[1]]);
    await service.watchLate();
    await service.watchLate();
    expect(alert.caughtUp).toHaveBeenCalledTimes(1);
  });

  it('al apagarla cierra el aviso abierto, y al volver a encender espera otra vez la segunda vuelta', async () => {
    const { service, prisma, settings, alert } = build();
    settings.openStores.mockResolvedValue([3]);
    prisma.$queryRaw.mockResolvedValue([{ source_type: 'order', source_id: 7 }]);
    await service.watchLate();
    await service.watchLate();
    expect(alert.late).toHaveBeenCalledTimes(1);

    settings.openStores.mockResolvedValue([]);
    await service.watchLate();
    await service.watchLate();
    expect(alert.caughtUp).toHaveBeenCalledTimes(1);

    settings.openStores.mockResolvedValue([3]);
    await service.watchLate();
    expect(alert.late).toHaveBeenCalledTimes(1);
    await service.watchLate();
    expect(alert.late).toHaveBeenCalledTimes(2);
  });

  it('avisa los descuadres juntos por negocio', async () => {
    const { service, prisma, alert } = build();
    prisma.$queryRaw.mockResolvedValue([
      { id: 1, organization_id: 10 }, { id: 2, organization_id: 11 }, { id: 3, organization_id: 10 },
    ]);
    expect(await service.checkBalances()).toBe(3);
    expect(alert.report.mock.calls).toEqual([[10, [1, 3]], [11, [2]]]);
  });
});

describe('Cola loyalty-evaluate', () => {
  it('no repite una venta que espera, y reintenta', async () => {
    const queue = { addBulk: jest.fn().mockResolvedValue([]) };
    const sources = Array.from({ length: 501 }, (_, n) => ({ type: 'order' as const, id: n + 1 }));
    await new LoyaltyEvaluateQueue(queue as never).add(sources);
    expect(queue.addBulk.mock.calls.map(([jobs]) => jobs.length)).toEqual([500, 1]);
    expect(queue.addBulk.mock.calls[1][0][0]).toMatchObject({
      data: { source_type: 'order', source_id: 501 },
      opts: { deduplication: { id: 'order-501' }, attempts: 5 },
    });
  });

  it('suelta la marca antes de leer la venta: lo que cambie mientras corre deja otro trabajo', async () => {
    const steps: string[] = [];
    const ledger = {
      evaluate: jest.fn(async () => {
        steps.push('mide');
        return { stamps: 1, reason: null };
      }),
    };
    const job = {
      data: { source_type: 'layaway', source_id: 4 },
      removeDeduplicationKey: jest.fn(async () => steps.push('suelta')),
    };
    const notices = { prompt: jest.fn(async () => undefined) };
    const processor = new LoyaltyEvaluateProcessor(ledger as never, notices as never);
    const result = await processor.process(job as never);
    expect(result).toEqual({ stamps: 1, reason: null });
    // «Premio listo» sale al momento; una venta sin sello no despierta nada.
    expect(notices.prompt).toHaveBeenCalledTimes(1);
    ledger.evaluate.mockResolvedValueOnce({ stamps: 0, reason: null });
    await processor.process({ ...job, removeDeduplicationKey: async () => undefined } as never);
    expect(notices.prompt).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(['suelta', 'mide']);
    expect(ledger.evaluate).toHaveBeenCalledWith({ type: 'layaway', id: 4 });
  });
});

describe('LoyaltyEvaluatorJob', () => {
  it('un barrido no empieza si el anterior sigue, y un fallo no deja trabado el siguiente', async () => {
    let finish!: (count: number) => void;
    const sweep = jest.fn(() => new Promise<number>((resolve) => (finish = resolve)));
    const watchLate = jest.fn().mockRejectedValue(new Error('no se pudo mirar'));
    const job = new LoyaltyEvaluatorJob({ sweep, watchLate } as never);
    const first = job.recent();
    await new Promise(setImmediate);
    await job.recent();
    expect(sweep).toHaveBeenCalledTimes(1);
    finish(2);
    await first;

    sweep.mockRejectedValueOnce(new Error('base ocupada') as never);
    await expect(job.recent()).resolves.toBeUndefined();
    sweep.mockResolvedValueOnce(0);
    await job.recent();
    expect(sweep).toHaveBeenCalledTimes(3);
  });

  it('de noche revisa el libro aunque el barrido falle', async () => {
    const evaluator = { sweep: jest.fn().mockRejectedValue(new Error('x')), checkBalances: jest.fn().mockResolvedValue(0) };
    await new LoyaltyEvaluatorJob(evaluator as never).nightly();
    expect(evaluator.sweep).toHaveBeenCalledWith(SWEEP_WINDOWS.nightly);
    expect(evaluator.checkBalances).toHaveBeenCalledTimes(1);
  });
});

describe('LoyaltyBalanceAlert', () => {
  it('avisa a Vendix, con un solo aviso por negocio, y nunca lanza', async () => {
    const report = jest.fn().mockResolvedValue(undefined);
    const recover = jest.fn().mockResolvedValue(undefined);
    const alert = new LoyaltyBalanceAlert(
      { report, recover } as never,
      { getPlatformOrganizationId: jest.fn().mockResolvedValue(1) } as never,
    );
    await alert.report(10, [4, 5]);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        dedupeKey: 'loyalty-balance:10', source: 'loyalty_ledger', organizationId: 1, affected: { organizationId: 10 },
      }),
    );
    report.mockRejectedValue(new Error('sin correo'));
    await expect(alert.report(10, [4])).resolves.toBeUndefined();
    await expect(alert.late(2)).resolves.toBeUndefined();
    // Se cierra con la misma llave con que se abrió.
    const { source, dedupeKey } = report.mock.lastCall[0];
    await alert.caughtUp();
    expect(recover).toHaveBeenCalledWith({ source, dedupeKey });
  });
});

describe('LoyaltyPreviewDto', () => {
  const errors = (over: object) =>
    validateSync(plainToInstance(LoyaltyPreviewDto, { customer_id: 1, items: [{ product_id: 2, quantity: 1, total: 30_000 }], ...over }))
      .map((error) => error.property);

  it('acepta una venta normal y rechaza montos imposibles', () => {
    expect(errors({ discounts: 1_000.5, order_id: 9 })).toEqual([]);
    // Sin productos todavía: la caja muestra el avance apenas se elige al cliente.
    expect(errors({ items: [] })).toEqual([]);
    expect(errors({ items: [{ quantity: 1, total: -1 }] })).toEqual(['items']);
    expect(errors({ items: [{ quantity: 0, total: 1 }] })).toEqual(['items']);
    expect(errors({ discounts: 0.001 })).toEqual(['discounts']);
  });
});
