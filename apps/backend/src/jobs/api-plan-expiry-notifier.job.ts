import { jobOrigin } from '../common/queue/job-origin';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Prisma, store_subscription_state_enum } from '@prisma/client';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Colombia no tiene horario de verano: UTC-5 fijo. */
const COLOMBIA_OFFSET_MS = 5 * 60 * 60 * 1000;

export type ApiPlanExpiryKind = '7d' | '3d' | '1d' | 'cutoff';

/** BullMQ job name routed by `EmailNotificationsProcessor`. */
export const API_PLAN_EXPIRY_EMAIL_JOB = 'subscription.api-plan-expiry.email';

/**
 * Suscripciones leídas por página. Se pagina por `id` (cursor) hasta agotar la
 * ventana: ningún comercio se queda sin aviso por un tope fijo.
 */
export const API_PLAN_EXPIRY_PAGE_SIZE = 200;

/** `subscription_events.payload.reason` de la marca anti-duplicado. */
export const API_PLAN_EXPIRY_REMINDER_REASON = 'api_plan_expiry_reminder';

/** Días de calendario (Colombia) que faltan -> tipo de aviso (S21, P31 = A). */
const KIND_BY_DAYS_LEFT: Record<number, ApiPlanExpiryKind> = {
  7: '7d',
  3: '3d',
  1: '1d',
  0: 'cutoff',
};

/**
 * Cron diario (09:00 UTC) que avisa al aliado antes de que venza la
 * suscripción de cada comercio con plan API (`subscription_plans.is_api_plan`):
 * 7, 3 y 1 día antes y el día del corte (S21, K5, K6, P31 = A). No hay días de
 * gracia, por eso el aviso del corte dice que la emisión ya se detuvo.
 *
 * Idempotencia: igual que `SubscriptionArchivedPlanNotifierJob`, una fila de
 * `subscription_events` (`type='state_transition'`, el enum no tiene un valor
 * propio y no se crean migraciones) con `payload.reason`, `payload.bucket` y
 * `payload.current_period_end`: un aviso por (suscripción, tipo, período). Si
 * la suscripción se renueva, su `current_period_end` se mueve fuera de la
 * ventana y no se envía nada; el período nuevo puede avisarse de nuevo.
 */
@Injectable()
export class ApiPlanExpiryNotifierJob {
  private readonly logger = new Logger(ApiPlanExpiryNotifierJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    @InjectQueue('email-notifications')
    private readonly emailQueue: Queue,
  ) {}

  @Cron('0 9 * * *')
  async handleApiPlanExpiryNotifications(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('API plan expiry notifier already running, skipping');
      return;
    }
    this.isRunning = true;

    try {
      await this.runOnce();
    } catch (err: any) {
      this.logger.error(
        `API plan expiry notifier batch failed: ${err?.message ?? err}`,
        err?.stack,
      );
    } finally {
      this.isRunning = false;
    }
  }

  /** Visible for tests; `now` inyectable para fijar el reloj. */
  async runOnce(
    now: Date = new Date(),
  ): Promise<{ enqueued: number; skipped: number }> {
    // Desde el inicio del día de Colombia: el aviso del corte también debe
    // salir si la hora del corte de hoy ya pasó (la emisión ya se detuvo).
    const startOfColombiaDay = new Date(
      this.colombiaDayIndex(now) * DAY_MS + COLOMBIA_OFFSET_MS,
    );
    const horizon = new Date(now.getTime() + 8 * DAY_MS);

    let enqueued = 0;
    let skipped = 0;
    let lastId = 0;

    for (;;) {
      const subs = await this.prisma.withoutScope().store_subscriptions.findMany({
        where: {
          id: { gt: lastId },
          state: 'active',
          current_period_end: { gte: startOfColombiaDay, lte: horizon },
          plan: { is_api_plan: true },
        },
        select: {
          id: true,
          store_id: true,
          state: true,
          current_period_end: true,
        },
        orderBy: { id: 'asc' },
        take: API_PLAN_EXPIRY_PAGE_SIZE,
      });
      if (subs.length === 0) break;
      lastId = subs[subs.length - 1].id;

      for (const sub of subs) {
        const outcome = await this.notify(sub, now);
        if (outcome === 'enqueued') enqueued++;
        if (outcome === 'skipped') skipped++;
      }

      if (subs.length < API_PLAN_EXPIRY_PAGE_SIZE) break;
    }

    return { enqueued, skipped };
  }

  /** Un aviso para una suscripción; nunca lanza (un error no frena el lote). */
  private async notify(
    sub: {
      id: number;
      store_id: number;
      state: store_subscription_state_enum;
      current_period_end: Date | null;
    },
    now: Date,
  ): Promise<'enqueued' | 'skipped' | null> {
    try {
      if (!sub.current_period_end) return null;

      const kind = this.classify(sub.current_period_end, now);
      if (!kind) return null;

      const periodEndIso = sub.current_period_end.toISOString();

      const alreadySent = await this.prisma
        .withoutScope()
        .subscription_events.findFirst({
          where: {
            store_subscription_id: sub.id,
            type: 'state_transition',
            AND: [
              {
                payload: {
                  path: ['reason'],
                  equals: API_PLAN_EXPIRY_REMINDER_REASON,
                },
              },
              { payload: { path: ['bucket'], equals: kind } },
              {
                payload: {
                  path: ['current_period_end'],
                  equals: periodEndIso,
                },
              },
            ],
          },
          select: { id: true },
        });

      if (alreadySent) return 'skipped';

      await this.emailQueue.add(
        API_PLAN_EXPIRY_EMAIL_JOB,
        {
          subscriptionId: sub.id,
          storeId: sub.store_id,
          kind,
          periodEndsAt: periodEndIso,
          ...jobOrigin('cron:api-plan-expiry-notifier'),
        },
        {
          jobId: `api-plan-expiry:${sub.id}:${kind}:${periodEndIso}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: { count: 50 },
          removeOnFail: { count: 50 },
        },
      );

      await this.prisma.withoutScope().subscription_events.create({
        data: {
          store_subscription_id: sub.id,
          type: 'state_transition',
          from_state: sub.state,
          to_state: sub.state,
          payload: {
            reason: API_PLAN_EXPIRY_REMINDER_REASON,
            bucket: kind,
            current_period_end: periodEndIso,
          } as Prisma.InputJsonValue,
          triggered_by_job: 'api-plan-expiry-notifier',
        },
      });

      this.logger.log(
        `API_PLAN_EXPIRY_ENQUEUED sub=${sub.id} store=${sub.store_id} kind=${kind} period_end=${periodEndIso}`,
      );
      return 'enqueued';
    } catch (perSubErr: any) {
      this.logger.error(
        `API plan expiry notifier failed for sub ${sub.id}: ${perSubErr?.message ?? perSubErr}`,
        perSubErr?.stack,
      );
      return null;
    }
  }

  private colombiaDayIndex(date: Date): number {
    return Math.floor((date.getTime() - COLOMBIA_OFFSET_MS) / DAY_MS);
  }

  /** Tipo de aviso según los días de calendario (Colombia) hasta el corte. */
  private classify(periodEnd: Date, now: Date): ApiPlanExpiryKind | null {
    const daysLeft = this.colombiaDayIndex(periodEnd) - this.colombiaDayIndex(now);
    return KIND_BY_DAYS_LEFT[daysLeft] ?? null;
  }
}
