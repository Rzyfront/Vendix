import { Prisma } from '@prisma/client';
import { LayawayOverdueJob } from '../../../jobs/layaway-overdue.job';
import { LayawayRemindersJob } from '../../../jobs/layaway-reminders.job';
import { LayawayService, type OpeningLayaway } from './layaway.service';

/**
 * u6-10 · planes separe que ya venían andando
 * (odd/tasks/importador-universal.md §18.3, PERLA-O6 6 a 8). El recorrido
 * completo, con caja, asiento y reserva reales, está en
 * `imports/adapters/layaway/layaway-opening.runner.postgres.spec.ts`.
 */

const D = (n: number) => new Prisma.Decimal(n);
const day = (days: number) => new Date(Date.now() + days * 86_400_000);
const input = (extra: Partial<OpeningLayaway> = {}): OpeningLayaway => ({
  store_id: 10, customer_id: 3, total_amount: D(300_000), paid_amount: D(120_000),
  items: [{ product_id: 100, product_variant_id: null, product_name: 'Televisor', variant_name: null, sku: 'TV', quantity: 2, unit_price: D(150_000), subtotal: D(300_000) }],
  installments: [{ amount: D(100_000), due_date: day(-3) }, { amount: D(80_000), due_date: day(30) }],
  today: day(0).toISOString().slice(0, 10), started_at: day(-60), currency: null, notes: 'Plan S-1 del sistema anterior', internal_notes: 'Número original: S-1', created_by_user_id: 9,
  ...extra,
});

function build() {
  const order: string[] = [];
  const tx = {
    $queryRaw: jest.fn(async () => { order.push('lock'); return [{ id: 5 }]; }),
    layaway_plans: {
      findFirst: jest.fn().mockResolvedValue({ plan_number: 'LAY-00007' }),
      create: jest.fn().mockResolvedValue({ id: 5 }),
      findUnique: jest.fn(async () => { order.push('read'); return null; }),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    layaway_items: { create: jest.fn().mockResolvedValue({}) },
    layaway_installments: { createMany: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({}) },
    layaway_payments: { create: jest.fn() },
  };
  const stock = { getDefaultLocationForProduct: jest.fn().mockResolvedValue(4), reserveStock: jest.fn(), releaseReservationsByReference: jest.fn() };
  const events = { emit: jest.fn() };
  const movements = { recordModuleCashMovement: jest.fn() };
  const sessions = { assertSessionForSales: jest.fn() };
  const wallet = { creditInTransaction: jest.fn() };
  const service = new LayawayService(
    { $transaction: (fn: (t: unknown) => unknown) => fn(tx) } as never, stock as never, events as never, movements as never, sessions as never, wallet as never,
  );
  const untouched = () => [tx.layaway_payments.create, events.emit, movements.recordModuleCashMovement, sessions.assertSessionForSales, wallet.creditInTransaction].map((f) => f.mock.calls.length);
  return { service, tx, stock, order, untouched };
}

describe('LayawayService · apertura', () => {
  it('lo abonado va en el plan: sin abono, caja, sesión, billetera ni eventos; y reserva en la misma transacción', async () => {
    const { service, tx, stock, untouched } = build();
    expect(await service.createOpening(tx as never, input())).toEqual({ id: 5, plan_number: 'LAY-00008' });
    const { data } = tx.layaway_plans.create.mock.calls[0][0];
    expect([data.state, +data.paid_amount, +data.down_payment_amount, +data.remaining_amount, data.num_installments]).toEqual(['active', 120_000, 120_000, 180_000, 2]);
    expect(tx.layaway_installments.createMany.mock.calls[0][0].data.map((i: { state: string; amount: Prisma.Decimal }) => [i.state, +i.amount])).toEqual([['overdue', 100_000], ['pending', 80_000]]);
    expect(stock.reserveStock).toHaveBeenCalledWith(100, undefined, 4, 2, 'layaway', 5, 9, true, tx, null);
    expect(untouched()).toEqual([0, 0, 0, 0, 0]);
  });

  it('con todas las cuotas vencidas entra vencido; sin cuotas por pagar, activo', async () => {
    const { service, tx } = build();
    await service.createOpening(tx as never, input({ installments: [{ amount: D(180_000), due_date: day(-1) }] }));
    await service.createOpening(tx as never, input({ paid_amount: D(300_000), installments: [] }));
    expect(tx.layaway_plans.create.mock.calls.map(([{ data }]) => data.state)).toEqual(['overdue', 'active']);
  });

  it('la que vence hoy entra pendiente; la de ayer, vencida', async () => {
    const { service, tx } = build();
    const due = (date: string) => ({ amount: D(90_000), due_date: new Date(date) });
    await service.createOpening(tx as never, input({ today: '2027-01-10', installments: [due('2027-01-09'), due('2027-01-10')] }));
    expect(tx.layaway_installments.createMany.mock.calls[0][0].data.map((i: { state: string }) => i.state)).toEqual(['overdue', 'pending']);
  });

  it.each([
    ['abonado más que el total', { paid_amount: D(300_001) }, 'LAY_PAYMENT_001'],
    ['cuotas que no suman lo que debe', { installments: [{ amount: D(1), due_date: day(1) }] }, 'LAY_INSTALLMENT_001'],
  ])('%s: no crea nada', async (_what, extra, errorCode) => {
    const { service, tx } = build();
    await expect(service.createOpening(tx as never, input(extra))).rejects.toMatchObject({ errorCode });
    expect(tx.layaway_plans.create).not.toHaveBeenCalled();
  });

  it('deshacer cancela, libera la reserva y no toca plata ni avisa; uno ya cerrado se rechaza', async () => {
    const { service, tx, stock, untouched } = build();
    await service.revertOpening(tx as never, 10, 5, 'Reversión de la importación #3');
    expect(tx.layaway_plans.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 5, store_id: 10 }, data: { state: 'cancelled', cancellation_reason: 'Reversión de la importación #3' } });
    expect([stock.releaseReservationsByReference.mock.calls, untouched()]).toEqual([[['layaway', 5, 'cancelled', tx]], [0, 0, 0, 0, 0]]);
    tx.layaway_plans.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.revertOpening(tx as never, 10, 5, 'x')).rejects.toMatchObject({ errorCode: 'LAY_STATE_001' });
    expect(stock.releaseReservationsByReference).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['abonar', (s: LayawayService) => s.makePayment(5, { amount: 1, store_payment_method_id: 2 })],
    ['completar', (s: LayawayService) => s.complete(5)],
    ['cambiar las cuotas', (s: LayawayService) => s.modifyInstallments(5, { installments: [] })],
  ])('%s bloquea la fila del plan antes de leerla', async (_what, act) => {
    const { service, order } = build();
    await expect(act(service)).rejects.toMatchObject({ errorCode: 'LAY_FIND_001' });
    expect(order).toEqual(['lock', 'read']);
  });

  it('una fila de pago, o lo abonado distinto de lo que trajo, es un abono en Vendix', async () => {
    const { service, tx } = build();
    const plan = (id: number, paid: number, payments: number) => ({ id, plan_number: `LAY-${id}`, customer_id: 3, state: 'active', paid_amount: D(paid), down_payment_amount: D(100), _count: { layaway_payments: payments } });
    tx.layaway_plans.findMany.mockResolvedValue([plan(1, 100, 0), plan(2, 100, 1), plan(3, 150, 0)]);
    const states = await service.openingStates(tx as never, 10, [1, 2, 3], { lock: true });
    expect([...states.values()].map((s) => s.has_payments)).toEqual([false, true, true]);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });
});

describe('trabajos de separados · planes que cargó el importador', () => {
  const NOW = new Date('2027-01-15T15:00:00Z');
  beforeEach(() => jest.useFakeTimers().setSystemTime(NOW));
  afterEach(() => jest.useRealTimers());

  /** Plan 1 was loaded at `applied_at`; plan 2 is of Vendix. */
  function world(applied_at: string, timezone: string | null = 'America/Bogota', general: object = {}) {
    const installments = [1, 2].map((id) => ({
      id, layaway_plan_id: id, installment_number: 1, amount: D(10), due_date: NOW, layaway_plan: { id, store_id: 10, plan_number: `LAY-${id}`, customer_id: 3 },
    }));
    const events = { emit: jest.fn() };
    const prisma = {
      layaway_installments: { findMany: jest.fn().mockResolvedValue(installments), updateMany: jest.fn(async ({ where }) => ({ count: where.id.in?.length ?? 1 })), count: jest.fn(async ({ where }) => (where.state === 'overdue' ? 1 : 0)) },
      layaway_plans: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      import_run_items: {
        findMany: jest.fn(async ({ where }) => [{ entity_id: 1, store_id: 10, applied_at: new Date(applied_at) }].filter((i) => where.entity === 'layaway_opening' && where.store_id.in.includes(i.store_id) && i.applied_at >= where.applied_at.gte)),
      },
      stores: { findMany: jest.fn().mockResolvedValue([{ id: 10, timezone, store_settings: { settings: { general } } }]) },
    };
    const told = () => events.emit.mock.calls.map(([name, event]) => [name, event.plan_id]);
    return { prisma, events, told };
  }

  it.each([
    ['cargado hoy', '2027-01-15T06:00:00Z', [2]],
    ['cargado ayer a última hora de Bogotá', '2027-01-15T04:59:00Z', [1, 2]],
    ['cargado hace días', '2027-01-10T15:00:00Z', [1, 2]],
  ])('%s: a quién le escriben', async (_what, applied_at, plans) => {
    const overdue = world(applied_at);
    await new LayawayOverdueJob(overdue.prisma as never, overdue.events as never).handleOverdueDetection();
    expect(overdue.told()).toEqual(plans.map((id) => ['layaway.overdue', id]));
    // The one loaded today is not touched: tomorrow it is marked and told, once.
    expect(overdue.prisma.layaway_installments.updateMany.mock.calls[0][0].where).toEqual({ id: { in: plans }, state: 'pending' });
    expect(overdue.prisma.layaway_plans.updateMany.mock.calls.map(([{ where }]) => where)).toEqual(plans.map((id) => ({ id, state: 'active' })));

    const reminders = world(applied_at);
    await new LayawayRemindersJob(reminders.prisma as never, reminders.events as never).handlePaymentReminders();
    expect(reminders.told()).toEqual(plans.map((id) => ['layaway.payment_reminder', id]));
    expect(reminders.prisma.layaway_installments.updateMany.mock.calls.map(([{ where }]) => where)).toEqual(
      plans.map((id) => ({ id, state: 'pending', reminder_sent_at: null, layaway_plan: { state: 'active' } })),
    );
  });

  it('un plan que dejó de estar activo mientras corría no avisa', async () => {
    const { prisma, events, told } = world('2027-01-10T15:00:00Z');
    prisma.layaway_plans.updateMany.mockResolvedValueOnce({ count: 0 });
    await new LayawayOverdueJob(prisma as never, events as never).handleOverdueDetection();
    expect(told()).toEqual([['layaway.overdue', 2]]);
  });

  it('u6-39 · un plan que se pagó, canceló o deshizo durante el recorrido no recibe el recordatorio', async () => {
    const { prisma, events, told } = world('2027-01-10T15:00:00Z');
    prisma.layaway_installments.updateMany.mockResolvedValueOnce({ count: 0 });
    await new LayawayRemindersJob(prisma as never, events as never).handlePaymentReminders();
    expect(told()).toEqual([['layaway.payment_reminder', 2]]);
  });

  it('la zona guardada solo en la configuración de la tienda también cuenta', async () => {
    // 23:30 of the 14th in Bogotá, already the 15th in Madrid.
    const { prisma, events, told } = world('2027-01-15T04:30:00Z', null, { timezone: 'Europe/Madrid' });
    await new LayawayOverdueJob(prisma as never, events as never).handleOverdueDetection();
    expect(told()).toEqual([['layaway.overdue', 2]]);
  });
});
