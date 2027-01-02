import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { GrantRewardDto } from './rewards.dto';
import { RewardsService } from './rewards.service';

const DAY = 86_400_000;
const NOW = new Date('2026-12-30T15:00:00Z');
const END = new Date('2027-01-10T15:00:00Z');
const plus = (date: Date, days: number) => new Date(date.getTime() + days * DAY);

const plan = (id: number, name: string, base_price: number, over: object = {}) => ({
  id,
  name,
  code: `plan-${id}`,
  plan_group_code: name.toLowerCase(),
  base_price,
  billing_cycle: 'monthly',
  currency: 'COP',
  ...over,
});
const BASICO = plan(1, 'Básico', 30_000);
const PRO = plan(2, 'Pro', 60_000);
const PRO_ANUAL = plan(3, 'Pro', 600_000, { billing_cycle: 'annual' });
const TURBO = plan(4, 'Turbo', 100_000);
const OFFER = {
  code: 'medium',
  name: 'Mediana',
  tokens: 5_000_000,
  price: 25_000,
  currency: 'COP',
  validity_days: 30,
  version: 1,
};

function setup(over: Record<string, unknown> = {}, openInvoices = 0) {
  const sub: any = {
    id: 9,
    store_id: 5,
    state: 'active',
    store: { is_active: true },
    paid_plan: PRO,
    plan: PRO,
    reward_plan: null,
    reward_plan_until: null,
    current_period_end: END,
    next_billing_at: END,
    scheduled_cancel_at: null,
    scheduled_plan_change_at: null,
    ...over,
  };
  const rewards: any[] = [];
  const prisma: any = {
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn(async (work: any) => work(prisma)),
    store_subscriptions: {
      findUnique: jest.fn(async () => sub),
      findMany: jest.fn(async (..._args: any[]) => []),
      update: jest.fn(async (..._args: any[]) => sub),
    },
    store_subscription_rewards: {
      findUnique: jest.fn(
        async ({ where }: any) =>
          rewards.find((r) => r.idempotency_key === where.idempotency_key) ?? null,
      ),
      findMany: jest.fn(async (..._args: any[]) => rewards),
      count: jest.fn(async () => rewards.length),
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: rewards.length + 1,
          created_at: NOW,
          admin_email_status: 'pending',
          store_email_status: 'pending',
          whatsapp_status: 'pending',
          store: { id: 5, name: 'Tienda Centro', organizations: { name: 'Comercial Ejemplo' } },
          ...data,
        };
        rewards.push(row);
        return row;
      }),
      update: jest.fn(async (..._args: any[]) => ({})),
    },
    store_ai_topups: { create: jest.fn(async (..._args: any[]) => ({ id: 77 })) },
    subscription_invoices: { count: jest.fn(async () => openInvoices) },
    subscription_plans: {
      findMany: jest.fn(async () => [BASICO, PRO, PRO_ANUAL, TURBO]),
    },
    users: {
      findMany: jest.fn(async () => [{ id: 3, first_name: 'Ana', last_name: 'Torres' }]),
    },
  };
  const resolver = { invalidate: jest.fn(async () => undefined) };
  const entitlements = { invalidate: jest.fn(async () => undefined) };
  const notices = {
    send: jest.fn(async (..._args: any[]) => ({
      admin_email_status: 'sent',
      store_email_status: 'sent',
      whatsapp_status: 'not_linked',
    })),
  };
  const service = new RewardsService(
    prisma,
    { listOnSale: jest.fn(async () => [OFFER]) } as any,
    resolver as any,
    entitlements as any,
    notices as any,
  );
  const grant = (dto: Partial<GrantRewardDto>, key = 'k1') =>
    service.grant(
      { store_id: 5, reason: 'Recomendó Vendix', idempotency_key: key, ...dto } as GrantRewardDto,
      3,
    );
  return { service, prisma, rewards, resolver, entitlements, notices, grant };
}

describe('RewardsService (QUI-1531)', () => {
  beforeEach(() => jest.useFakeTimers({ now: NOW }));
  afterEach(() => jest.useRealTimers());

  it('da un paquete de IA de $0 y deja el registro completo', async () => {
    const t = setup();
    const view = await t.grant({ kind: 'ai_topup', offer_code: 'medium' });

    expect(t.prisma.store_ai_topups.create.mock.calls[0][0].data).toMatchObject({
      store_id: 5,
      state: 'paid',
      amount: 0,
      payment_method: 'reward',
      tokens_purchased: 5_000_000,
      purchased_at: NOW,
      expires_at: plus(NOW, 30),
    });
    expect(t.prisma.store_subscriptions.update).not.toHaveBeenCalled();
    expect(t.rewards[0]).toMatchObject({
      store_id: 5,
      kind: 'ai_topup',
      reason: 'Recomendó Vendix',
      granted_by_user_id: 3,
      topup_id: 77,
    });
    expect(view).toMatchObject({
      store: { name: 'Tienda Centro', organization_name: 'Comercial Ejemplo' },
      summary: 'Paquete de IA Mediana por 30 días',
      granted_by: 'Ana Torres',
      admin_email_status: 'sent',
      whatsapp_status: 'not_linked',
    });
  });

  it('suma días al periodo y corre el próximo cobro y lo que esperaba su final', async () => {
    const t = setup({ scheduled_cancel_at: END });
    const view = await t.grant({ kind: 'plan_days', days: 15 });
    expect(t.prisma.store_subscriptions.update.mock.calls[0][0].data).toMatchObject({
      current_period_end: plus(END, 15),
      next_billing_at: plus(END, 15),
      scheduled_cancel_at: plus(END, 15),
      scheduled_plan_change_at: null,
    });
    expect(view.summary).toBe('15 días más del plan Pro');
    expect(t.resolver.invalidate).toHaveBeenCalledWith(5);
    expect(t.entitlements.invalidate).toHaveBeenCalledWith(5);
  });

  it('con el periodo ya vencido, la cancelación programada también espera el nuevo final', async () => {
    const past = plus(NOW, -2);
    const t = setup({
      current_period_end: past,
      next_billing_at: past,
      scheduled_cancel_at: past,
    });
    await t.grant({ kind: 'plan_days', days: 15 });
    expect(t.prisma.store_subscriptions.update.mock.calls[0][0].data).toMatchObject({
      current_period_end: plus(NOW, 15),
      next_billing_at: plus(NOW, 15),
      scheduled_cancel_at: plus(NOW, 15),
    });
  });

  it('el aviso dice hasta cuándo dura', async () => {
    const t = setup();
    await t.grant({ kind: 'plan_upgrade', plan_id: 4, days: 30 });
    expect(t.notices.send.mock.calls[0][0].summary).toBe(
      '30 días del plan Turbo (hasta el 29 de enero de 2027)',
    );
    // Days of its own plan: the date is the end of the plan, not of the gift.
    await t.grant({ kind: 'plan_days', days: 15 }, 'k2');
    expect(t.notices.send.mock.calls[1][0].summary).toBe(
      '15 días más del plan Pro (tu plan ahora va hasta el 25 de enero de 2027)',
    );
  });

  it('no espera sin límite a los avisos: la recompensa ya está dada', async () => {
    const t = setup();
    let finish: (result: any) => void = () => undefined;
    t.notices.send.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const answer = t.grant({ kind: 'plan_days', days: 15 });
    await jest.advanceTimersByTimeAsync(5_000);
    expect((await answer).store_email_status).toBe('pending');

    finish({ admin_email_status: 'sent', store_email_status: 'sent', whatsapp_status: 'off' });
    await jest.advanceTimersByTimeAsync(0);
    expect(t.prisma.store_subscription_rewards.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ store_email_status: 'sent' }),
    });
  });

  it('no da días si hay una factura por pagar o el plan no vence', async () => {
    const t = setup({}, 1);
    await expect(t.grant({ kind: 'plan_days', days: 15 })).rejects.toMatchObject({
      errorCode: 'REWARD_002',
    });
    expect(t.prisma.store_subscriptions.update).not.toHaveBeenCalled();
    expect(t.rewards).toHaveLength(0);
    expect((await t.service.options(5)).days_blocked_reason).toContain(
      '«Vender, renovar o cambiar plan»',
    );

    const forever = setup({ paid_plan: { ...PRO, billing_cycle: 'lifetime' } });
    expect(await forever.service.options(5)).toMatchObject({
      days_blocked_reason: expect.stringContaining('no vence'),
      plans: [],
    });
  });

  it('ofrece solo planes superiores al que ya paga', async () => {
    const t = setup();
    expect((await t.service.options(5)).plans).toEqual([{ id: 4, name: 'Turbo' }]);
    await expect(
      t.grant({ kind: 'plan_upgrade', plan_id: 1, days: 30 }),
    ).rejects.toMatchObject({ errorCode: 'REWARD_002' });
  });

  it('el plan superior empieza hoy, los días propios esperan y no toca lo que la tienda paga', async () => {
    const t = setup();
    const view = await t.grant({ kind: 'plan_upgrade', plan_id: 4, days: 30 });
    const { data } = t.prisma.store_subscriptions.update.mock.calls[0][0];
    expect(data).toEqual({
      reward_plan_id: 4,
      reward_plan_until: plus(NOW, 30),
      current_period_end: plus(END, 30),
      next_billing_at: plus(END, 30),
      scheduled_cancel_at: null,
      scheduled_plan_change_at: null,
      updated_at: NOW,
    });
    expect(view.summary).toBe('30 días del plan Turbo');
    expect(t.rewards[0]).toMatchObject({
      valid_until: plus(NOW, 30),
      period_end: plus(END, 30),
    });
  });

  it('con la renovación ya pagada, el cobro siguiente también espera', async () => {
    const t = setup({ next_billing_at: plus(END, 30), scheduled_plan_change_at: END });
    await t.grant({ kind: 'plan_upgrade', plan_id: 4, days: 15 });
    expect(t.prisma.store_subscriptions.update.mock.calls[0][0].data).toMatchObject({
      current_period_end: plus(END, 15),
      next_billing_at: plus(END, 45),
      scheduled_plan_change_at: plus(END, 15),
    });
  });

  it('un plan sin final recibe el regalo sin inventarle fechas', async () => {
    const t = setup({ current_period_end: null, next_billing_at: null });
    await t.grant({ kind: 'plan_upgrade', plan_id: 4, days: 15 });
    expect(t.prisma.store_subscriptions.update.mock.calls[0][0].data).toEqual({
      reward_plan_id: 4,
      reward_plan_until: plus(NOW, 15),
      updated_at: NOW,
    });
    expect(t.rewards[0].period_end).toBeNull();
  });

  it('no da un plan superior con una factura por pagar: al pagarla se perderían los días', async () => {
    const t = setup({}, 1);
    await expect(
      t.grant({ kind: 'plan_upgrade', plan_id: 4, days: 15 }),
    ).rejects.toMatchObject({ errorCode: 'REWARD_002' });
    expect(t.prisma.store_subscriptions.update).not.toHaveBeenCalled();
    expect((await t.service.options(5)).plans_blocked_reason).toContain('factura');
    expect((await setup().service.options(5)).plans_blocked_reason).toBeNull();
  });

  it('el mismo plan de regalo otra vez suma desde donde termina', async () => {
    const t = setup({ reward_plan: TURBO, reward_plan_until: plus(NOW, 10) });
    await t.grant({ kind: 'plan_upgrade', plan_id: 4, days: 15 });
    expect(
      t.prisma.store_subscriptions.update.mock.calls[0][0].data.reward_plan_until,
    ).toEqual(plus(NOW, 25));
  });

  it('una tienda desactivada no recibe recompensas aunque su suscripción siga activa', async () => {
    const t = setup({ store: { is_active: false } });
    for (const run of [
      () => t.service.options(5) as Promise<unknown>,
      () => t.grant({ kind: 'plan_days', days: 15 }),
    ]) {
      await expect(run()).rejects.toMatchObject({
        errorCode: 'REWARD_002',
        message: expect.stringContaining('desactivada'),
      });
    }
    expect(t.rewards).toHaveLength(0);
  });

  it.each(['trial', 'grace_soft', 'suspended', 'cancelled', 'no_plan'])(
    'rechaza una tienda en %s',
    async (state) => {
      const t = setup({ state });
      await expect(
        t.grant({ kind: 'ai_topup', offer_code: 'medium' }),
      ).rejects.toMatchObject({ errorCode: 'REWARD_001' });
      await expect(t.service.options(5)).rejects.toMatchObject({ errorCode: 'REWARD_001' });
      expect(t.prisma.store_ai_topups.create).not.toHaveBeenCalled();
      expect(t.notices.send).not.toHaveBeenCalled();
    },
  );

  it('solo busca entre tiendas con suscripción activa', async () => {
    const t = setup();
    await t.service.stores('centro');
    expect(t.prisma.store_subscriptions.findMany.mock.calls[0][0].where).toMatchObject({
      state: 'active',
      paid_plan_id: { not: null },
    });
  });

  it('doble clic: una sola recompensa y un solo aviso', async () => {
    const t = setup();
    const first = await t.grant({ kind: 'plan_days', days: 15 });
    const second = await t.grant({ kind: 'plan_days', days: 15 });
    expect(second.id).toBe(first.id);
    expect(t.rewards).toHaveLength(1);
    expect(t.prisma.store_subscriptions.update).toHaveBeenCalledTimes(1);
    expect(t.notices.send).toHaveBeenCalledTimes(1);
  });

  it('un aviso que falla no quita la recompensa', async () => {
    const t = setup();
    t.notices.send.mockRejectedValueOnce(new Error('sin red'));
    const view = await t.grant({ kind: 'plan_days', days: 30 });
    expect(view.id).toBe(1);
    expect(view.store_email_status).toBe('pending');
  });
});

describe('GrantRewardDto (QUI-1531)', () => {
  const errors = async (body: object) =>
    (
      await validate(
        plainToInstance(GrantRewardDto, {
          store_id: 5,
          kind: 'plan_days',
          days: 15,
          reason: 'Buen cliente',
          idempotency_key: '3f0f6c4e-6a43-4a53-9d0b-5a1f0a2f7c11',
          ...body,
        }),
      )
    ).map((error) => error.property);

  it('exige el motivo', async () => {
    expect(await errors({})).toEqual([]);
    expect(await errors({ reason: '   ' })).toEqual(['reason']);
  });

  it('solo acepta 15 o 30 días y pide lo propio de cada recompensa', async () => {
    expect(await errors({ days: 60 })).toEqual(['days']);
    expect(await errors({ kind: 'plan_upgrade' })).toEqual(['plan_id']);
    expect(await errors({ kind: 'ai_topup', days: undefined })).toEqual(['offer_code']);
  });
});
