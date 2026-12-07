// @ts-nocheck — pre-existing dev-branch type breakage in transitively imported
// services (GlobalPrismaService is missing several Prisma models). Mirrors
// subscription-archived-plan-notifier.job.spec.ts.
/// <reference types="jest" />
import { Test, TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import {
  ApiPlanExpiryNotifierJob,
  API_PLAN_EXPIRY_EMAIL_JOB,
  API_PLAN_EXPIRY_REMINDER_REASON,
  API_PLAN_EXPIRY_PAGE_SIZE,
} from './api-plan-expiry-notifier.job';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';

// 09:00 en Colombia (UTC-5) del 29-jul-2026.
const NOW = new Date('2026-07-29T14:00:00.000Z');

const API_PLAN = { id: 9, name: 'API Factura', is_api_plan: true };
const NORMAL_PLAN = { id: 5, name: 'Pro', is_api_plan: false };

/** Honors the `id > cursor` + `orderBy id` + `take` the job uses to paginate. */
function applyQuery(rows: any[], args: any): any[] {
  const filtered = applyWhere(rows, args.where)
    .filter((row) => args.where.id?.gt === undefined || row.id > args.where.id.gt)
    .sort((a, b) => a.id - b.id);
  return args.take === undefined ? filtered : filtered.slice(0, args.take);
}

function applyWhere(rows: any[], where: any): any[] {
  return rows.filter((row) => {
    if (where.state && row.state !== where.state) return false;
    const range = where.current_period_end;
    if (range) {
      if (!row.current_period_end) return false;
      const t = row.current_period_end.getTime();
      if (range.gte && t < range.gte.getTime()) return false;
      if (range.lte && t > range.lte.getTime()) return false;
    }
    if (
      where.plan?.is_api_plan !== undefined &&
      row.plan?.is_api_plan !== where.plan.is_api_plan
    )
      return false;
    return true;
  });
}

describe('ApiPlanExpiryNotifierJob', () => {
  let job: ApiPlanExpiryNotifierJob;
  let seeded: any[];
  let events: any[];
  let subsFindMany: jest.Mock;
  let queueAdd: jest.Mock;

  const sub = (id: number, end: string, extra: any = {}) => ({
    id,
    store_id: id + 100,
    state: 'active',
    current_period_end: new Date(end),
    plan: API_PLAN,
    ...extra,
  });

  beforeEach(async () => {
    seeded = [];
    events = [];
    subsFindMany = jest.fn(async (args: any) => applyQuery(seeded, args));
    queueAdd = jest.fn().mockResolvedValue(undefined);

    const eventsFindFirst = jest.fn(async ({ where }: any) => {
      const wanted: Record<string, any> = {};
      for (const c of where.AND ?? []) {
        wanted[c.payload.path[0]] = c.payload.equals;
      }
      return (
        events.find(
          (e) =>
            e.store_subscription_id === where.store_subscription_id &&
            e.type === where.type &&
            Object.entries(wanted).every(([k, v]) => e.payload[k] === v),
        ) ?? null
      );
    });
    const eventsCreate = jest.fn(async ({ data }: any) => {
      events.push(data);
    });

    const prismaMock = {
      withoutScope: () => ({
        store_subscriptions: { findMany: subsFindMany },
        subscription_events: {
          findFirst: eventsFindFirst,
          create: eventsCreate,
        },
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ApiPlanExpiryNotifierJob,
        { provide: GlobalPrismaService, useValue: prismaMock },
        { provide: getQueueToken('email-notifications'), useValue: { add: queueAdd } },
      ],
    }).compile();

    job = module.get(ApiPlanExpiryNotifierJob);
  });

  it('only queries active subscriptions on API plans', async () => {
    await job.runOnce(NOW);
    const where = subsFindMany.mock.calls[0][0].where;
    expect(where.state).toBe('active');
    expect(where.plan).toEqual({ is_api_plan: true });
  });

  it('enqueues one notice per step at 7d, 3d, 1d and on the cutoff day', async () => {
    seeded = [
      sub(1, '2026-08-05T14:00:00.000Z'), // 7 días
      sub(2, '2026-08-01T14:00:00.000Z'), // 3 días
      sub(3, '2026-07-30T14:00:00.000Z'), // 1 día
      sub(4, '2026-07-29T20:00:00.000Z'), // hoy 15:00 Colombia
    ];

    const result = await job.runOnce(NOW);

    expect(result).toEqual({ enqueued: 4, skipped: 0 });
    const kinds: Record<number, string> = {};
    for (const [name, payload, opts] of queueAdd.mock.calls) {
      expect(name).toBe(API_PLAN_EXPIRY_EMAIL_JOB);
      expect(payload.storeId).toBe(payload.subscriptionId + 100);
      expect(typeof payload.periodEndsAt).toBe('string');
      expect(opts.attempts).toBe(3);
      kinds[payload.subscriptionId] = payload.kind;
    }
    expect(kinds).toEqual({ 1: '7d', 2: '3d', 3: '1d', 4: 'cutoff' });

    expect(events).toHaveLength(4);
    for (const e of events) {
      expect(e.type).toBe('state_transition');
      expect(e.payload.reason).toBe(API_PLAN_EXPIRY_REMINDER_REASON);
      expect(e.payload.current_period_end).toBeDefined();
    }
  });

  it('does not notify on days outside the ladder (e.g. 5 days or 2 days)', async () => {
    seeded = [
      sub(1, '2026-08-03T14:00:00.000Z'),
      sub(2, '2026-07-31T14:00:00.000Z'),
    ];
    expect(await job.runOnce(NOW)).toEqual({ enqueued: 0, skipped: 0 });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('does not notify when the subscription was already renewed past the window', async () => {
    seeded = [sub(1, '2026-08-28T14:00:00.000Z')];
    expect(await job.runOnce(NOW)).toEqual({ enqueued: 0, skipped: 0 });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('does not notify cancelled subscriptions', async () => {
    seeded = [sub(1, '2026-08-01T14:00:00.000Z', { state: 'cancelled' })];
    await job.runOnce(NOW);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('does not send the same notice twice for the same period', async () => {
    seeded = [sub(1, '2026-08-01T14:00:00.000Z')];

    expect(await job.runOnce(NOW)).toEqual({ enqueued: 1, skipped: 0 });
    expect(await job.runOnce(NOW)).toEqual({ enqueued: 0, skipped: 1 });
    expect(queueAdd).toHaveBeenCalledTimes(1);
  });

  it('notifies again for the same step in a new period', async () => {
    seeded = [sub(1, '2026-08-01T14:00:00.000Z')];
    await job.runOnce(NOW);

    // Renovó y un mes después vuelve a estar a 3 días del corte.
    seeded = [sub(1, '2026-08-29T14:00:00.000Z')];
    const later = new Date('2026-08-26T14:00:00.000Z');
    expect(await job.runOnce(later)).toEqual({ enqueued: 1, skipped: 0 });
  });

  it('notifies every due subscription even beyond one page of results', async () => {
    // 1d before the cutoff for all of them: more rows than one page.
    seeded = Array.from({ length: API_PLAN_EXPIRY_PAGE_SIZE * 2 + 3 }, (_, i) =>
      sub(i + 1, '2026-07-30T14:00:00.000Z'),
    );
    const result = await job.runOnce(NOW);
    expect(result).toEqual({ enqueued: seeded.length, skipped: 0 });
    expect(subsFindMany).toHaveBeenCalledTimes(3);
    for (const [args] of subsFindMany.mock.calls) {
      expect(args.take).toBe(API_PLAN_EXPIRY_PAGE_SIZE);
      expect(args.orderBy).toEqual({ id: 'asc' });
    }
  });

  it('never selects normal (non API) plans', async () => {
    seeded = [sub(1, '2026-08-01T14:00:00.000Z', { plan: NORMAL_PLAN })];
    await job.runOnce(NOW);
    expect(queueAdd).not.toHaveBeenCalled();
  });
});
