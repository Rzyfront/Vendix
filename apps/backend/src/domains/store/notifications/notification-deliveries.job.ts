import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { notification_type_enum, Prisma } from '@prisma/client';
import { EmailResult } from '../../../email/interfaces/email.interface';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { NotificationRecipientsService } from './notification-recipients.service';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationEmailService } from './notification-email.service';
import { NotificationDeliveryPayload } from './notification-dispatcher.service';
import { getNotificationCatalogEntry } from './notification-catalog';
import {
  EffectiveNotificationFlow,
  NotificationFlowPolicyService,
} from './flows/notification-flow-policy.service';
import { getNotificationFlow } from './flows/notification-flow-catalog';
import { NoticeSilenceService } from './silence/notice-silence.service';
import { HELD_BY_SILENCE, NoticeSubject, ReadyEmail } from './silence/notice-silence.util';
import {
  DELIVERY_BACKOFF_MINUTES,
  DELIVERY_BATCH,
  DELIVERY_CYCLE_BUDGET_MS,
  DELIVERY_LEASE_MINUTES,
  DELIVERY_MAX_ATTEMPTS,
} from './notification-delivery.constants';

export {
  DELIVERY_BACKOFF_MINUTES,
  DELIVERY_BATCH,
  DELIVERY_CYCLE_BUDGET_MS,
  DELIVERY_LEASE_MINUTES,
  DELIVERY_MAX_ATTEMPTS,
} from './notification-delivery.constants';
/** `error` de una fila que agotó sus intentos sin que su worker terminara. */
export const DELIVERY_ABANDONED_ERROR =
  'Abandoned while sending after the last attempt (worker died)';

export interface ClaimedDelivery {
  id: number;
  store_id: number;
  user_id: number;
  type: notification_type_enum;
  payload: Prisma.JsonValue;
  attempts: number;
  created_at: Date;
}

export interface DeliverySummary {
  claimed: number;
  sent: number;
  skipped: number;
  /** Esperan el fin del horario sin molestar o de la pausa (QUI-1395). */
  held: number;
  retried: number;
  failed: number;
}

type DeliveryOutcome =
  | { status: 'sent' }
  | { status: 'skipped'; reason: string }
  | { status: 'held'; until: Date };

/**
 * Entrega el correo de los avisos personales encolados por
 * `NotificationDispatcher` en `notification_deliveries` (plan §3.1c, §3.4).
 * Mismo patrón que `WorkflowOutboxDispatcher`: los crons solo corren en el
 * worker (la API los desmonta, ver `unmountScheduledJobs` en main.ts) y el
 * claim es un único `UPDATE … WHERE id IN (… FOR UPDATE SKIP LOCKED)
 * RETURNING`, así dos workers nunca toman la misma fila. Entrega al menos una
 * vez.
 *
 * Antes de enviar vuelve a comprobar todo, porque entre encolar y enviar pudo
 * cambiar: el destinatario sigue siendo personal activo de ESA tienda, tiene
 * correo, su preferencia de Correo sigue encendida (solo en los tipos que la
 * tienen), el correo del flujo sigue encendido en la tienda (QUI-1196) y el
 * maestro de tienda no lo apagó. Si algo falla, la fila queda `skipped` con
 * el motivo, sin enviar. El correo sale con la plantilla que la tienda eligió
 * para el flujo o, sin ella, con el correo por defecto.
 *
 * En el horario sin molestar o la pausa de la persona, el correo espera y sale
 * al terminar (QUI-1395): con la campana del flujo apagada es su único rastro.
 * Flujos y los recordatorios envían su propio correo; en silencio lo dejan aquí
 * ya armado (`payload.email`) y sale con las reglas de ese emisor: el correo del
 * flujo, sin el maestro de tienda ni plantilla. El de Flujos llega también a
 * dueños y administradores de la organización sin vínculo con la tienda. Si lo
 * que avisaba (`payload.subject`) ya se atendió mientras esperaba, no sale.
 */
@Injectable()
export class NotificationDeliveriesJob {
  private readonly logger = new Logger(NotificationDeliveriesJob.name);
  private running = false;

  constructor(
    private readonly global_prisma: GlobalPrismaService,
    private readonly recipients: NotificationRecipientsService,
    private readonly preferences: NotificationPreferencesService,
    private readonly email_service: NotificationEmailService,
    private readonly flow_policy: NotificationFlowPolicyService,
    private readonly silence: NoticeSilenceService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async handle(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      return await this.drain();
    } catch (error) {
      this.logger.error(
        `Notification deliveries failed: ${(error as Error)?.message}`,
      );
      return 0;
    } finally {
      this.running = false;
    }
  }

  /** Lotes seguidos hasta que no quede nada vencido o se gaste el presupuesto. */
  async drain(
    budgetMs = DELIVERY_CYCLE_BUDGET_MS,
    clock: () => number = Date.now,
  ): Promise<number> {
    const startedAt = clock();
    let processed = 0;
    for (;;) {
      const summary = await this.dispatchBatch();
      processed += summary.sent + summary.skipped + summary.held + summary.retried + summary.failed;
      if (summary.claimed === 0 || clock() - startedAt >= budgetMs) break;
    }
    return processed;
  }

  async dispatchBatch(
    limit = DELIVERY_BATCH,
    now = new Date(),
  ): Promise<DeliverySummary> {
    const buried = await this.buryAbandoned(now);
    const rows = await this.claim(limit);
    const summary: DeliverySummary = {
      claimed: rows.length,
      sent: 0,
      skipped: 0,
      held: 0,
      retried: 0,
      failed: buried,
    };
    // The store master and each flow are read once per store and batch, not per row.
    // The same goes for the e-mail template each flow uses.
    const masters = new Map<number, Promise<boolean>>();
    const flows = new Map<string, Promise<EffectiveNotificationFlow>>();
    const templates = new Map<string, Promise<number | null>>();
    for (const row of rows) {
      try {
        const outcome = await this.deliver(row, now, masters, flows, templates);
        await this.finish(row, outcome);
        summary[outcome.status]++;
      } catch (error) {
        summary[await this.fail(row, error, now)]++;
      }
    }
    return summary;
  }

  /**
   * Una fila `pending` con el lease vencido y sin intentos restantes la dejó
   * un worker que murió en su último intento: pasa a `failed` en vez de quedar
   * en la cola para siempre. CAS por fila sobre el estado y el lease.
   */
  private async buryAbandoned(now: Date): Promise<number> {
    const { count } = await this.global_prisma.notification_deliveries.updateMany({
      where: {
        status: 'pending',
        channel: 'email',
        attempts: { gte: DELIVERY_MAX_ATTEMPTS },
        next_attempt_at: { lte: now },
      },
      data: { status: 'failed', error: DELIVERY_ABANDONED_ERROR },
    });
    if (count > 0) {
      this.logger.warn(`${count} e-mail deliveries FAILED: abandoned at their last attempt`);
    }
    return count;
  }

  private async claim(limit: number): Promise<ClaimedDelivery[]> {
    return this.global_prisma.$queryRaw<ClaimedDelivery[]>(
      Prisma.sql`
        UPDATE notification_deliveries SET
          attempts = attempts + 1,
          next_attempt_at = now() + ${Prisma.raw(`interval '${DELIVERY_LEASE_MINUTES} minutes'`)},
          updated_at = now()
        WHERE id IN (
          SELECT id FROM notification_deliveries
          WHERE status = 'pending'
            AND channel = 'email'
            AND next_attempt_at <= now()
            AND attempts < ${Prisma.raw(String(DELIVERY_MAX_ATTEMPTS))}
          ORDER BY next_attempt_at, id
          LIMIT ${limit}::int
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, store_id, user_id, type, payload, attempts, created_at`,
    );
  }

  private async deliver(
    row: ClaimedDelivery,
    now: Date,
    masters: Map<number, Promise<boolean>>,
    flows: Map<string, Promise<EffectiveNotificationFlow>> = new Map(),
    templates: Map<string, Promise<number | null>> = new Map(),
  ): Promise<DeliveryOutcome> {
    const payload = parsePayload(row.payload);
    // Flujos also writes to owners and admins without a store row, who have no
    // bell there: this e-mail is their only trace (QUI-1395).
    const from_workflow = !!payload.email && row.type === 'workflow_task';
    const recipient = from_workflow
      ? null
      : (await this.recipients.classify(row.store_id, [row.user_id])).get(row.user_id);
    if (!from_workflow && recipient?.kind !== 'staff') {
      return { status: 'skipped', reason: 'Recipient is no longer active staff of the store' };
    }
    const to = from_workflow
      ? await this.recipients.workflowEmail(row.store_id, row.user_id)
      : recipient?.email;
    if (!to) {
      return {
        status: 'skipped',
        reason: from_workflow ? 'Recipient is out of reach of the store or has no e-mail' : 'Recipient has no e-mail',
      };
    }
    if (getNotificationCatalogEntry(row.type)?.channels.email) {
      const prefs = await this.preferences.resolveForUsers(row.store_id, [row.user_id], row.type);
      if (!prefs.get(row.user_id)?.email) {
        return { status: 'skipped', reason: 'E-mail preference is off' };
      }
    }
    const silent = await this.silence.silentPeople(row.store_id, [row.user_id], row.type, 'email', now);
    const until = silent.get(row.user_id);
    if (until) return { status: 'held', until };
    const by_key = !!payload.flow_key && !!getNotificationFlow(payload.flow_key);
    const flow_id = `${row.store_id}|${by_key ? `flow:${payload.flow_key}` : `type:${row.type}`}`;
    let pending = flows.get(flow_id);
    if (!pending) {
      pending = by_key
        ? this.flow_policy.resolveFlow(row.store_id, payload.flow_key!)
        : this.flow_policy.resolveEmission(row.store_id, row.type);
      // A failed read is not remembered: the next row of the batch tries again.
      pending.catch(() => flows.delete(flow_id));
      flows.set(flow_id, pending);
    }
    const flow = await pending;
    if (!(payload.email ? flow.email_enabled : flow.hub_email)) {
      return { status: 'skipped', reason: 'Flow e-mail is off in the store' };
    }
    if (payload.email) {
      const subject = noticeSubject(row.payload);
      if (subject && !(await this.stillPending(row, subject))) {
        return { status: 'skipped', reason: 'Already attended while the e-mail waited' };
      }
      return delivered(await this.email_service.sendReady(to, payload.email));
    }
    let master = masters.get(row.store_id);
    if (!master) {
      master = this.email_service.isStoreEmailEnabled(row.store_id);
      masters.set(row.store_id, master);
    }
    if (!(await master)) {
      return { status: 'skipped', reason: 'Store e-mail notifications are disabled' };
    }

    let template_id: number | null | undefined;
    if (flow.flow_key) {
      const template_key = `${row.store_id}|${flow.flow_key}`;
      let template = templates.get(template_key);
      if (!template) {
        template = this.email_service.resolveFlowTemplateId(row.store_id, flow.flow_key);
        // A failed read is not remembered: the row retries, the next one reads again.
        template.catch(() => templates.delete(template_key));
        templates.set(template_key, template);
      }
      template_id = await template;
    }

    return delivered(await this.email_service.send({
      store_id: row.store_id,
      to,
      first_name: recipient?.first_name ?? null,
      title: payload.title,
      body: payload.body,
      url: payload.url,
      flow_key: flow.flow_key,
      created_at: row.created_at,
      template_id,
    }));
  }

  /** El recordatorio sigue sin hacer y a la misma hora, o queda alguna tarea suya abierta. */
  private async stillPending(row: ClaimedDelivery, subject: NoticeSubject): Promise<boolean> {
    const { store_id, user_id } = row;
    const found =
      subject.kind === 'reminder'
        ? await this.global_prisma.user_reminders.count({
            where: {
              id: subject.id,
              store_id,
              user_id,
              status: 'pending',
              notified_at: new Date(subject.notified_at),
            },
          })
        : await this.openTasksOf(store_id, user_id, subject.ids);
    return found > 0;
  }

  /** De esas tareas, las abiertas que siguen siendo suyas: otro pudo tomarla o recibirla al vencer. */
  private async openTasksOf(store_id: number, user_id: number, ids: number[]): Promise<number> {
    const roles = await this.global_prisma.user_roles.findMany({
      where: { user_id, OR: [{ store_id }, { store_id: null }] },
      select: { role_id: true },
    });
    const role_ids = roles.flatMap(({ role_id }) => role_id ?? []);
    return this.global_prisma.workflow_tasks.count({
      where: {
        id: { in: ids },
        store_id,
        status: { in: ['open', 'claimed'] },
        OR: [
          { assignee_user_id: user_id },
          {
            assignee_user_id: null,
            OR: [
              { group: { members: { some: { user_id } } } },
              { assignee_role_id: { in: role_ids } },
            ],
          },
        ],
      },
    });
  }

  private async finish(row: ClaimedDelivery, outcome: DeliveryOutcome): Promise<void> {
    const now = new Date();
    if (outcome.status === 'held') {
      // Esperar no gasta un intento.
      await this.global_prisma.notification_deliveries.updateMany({
        where: { id: row.id, status: 'pending' },
        data: { next_attempt_at: outcome.until, error: HELD_BY_SILENCE, attempts: { decrement: 1 } },
      });
      return;
    }
    await this.global_prisma.notification_deliveries.updateMany({
      where: { id: row.id, status: 'pending' },
      data:
        outcome.status === 'sent'
          ? { status: 'sent', sent_at: now, error: null }
          : { status: 'skipped', error: outcome.reason },
    });
  }

  private async fail(
    row: ClaimedDelivery,
    error: unknown,
    now: Date,
  ): Promise<'retried' | 'failed'> {
    const message = ((error as Error)?.message ?? String(error)).slice(0, 1000);
    const exhausted = row.attempts >= DELIVERY_MAX_ATTEMPTS;
    const delayMin =
      DELIVERY_BACKOFF_MINUTES[
        Math.min(row.attempts, DELIVERY_BACKOFF_MINUTES.length) - 1
      ];
    try {
      await this.global_prisma.notification_deliveries.updateMany({
        where: { id: row.id, status: 'pending' },
        data: exhausted
          ? { status: 'failed', error: message }
          : {
              error: message,
              next_attempt_at: new Date(now.getTime() + delayMin * 60_000),
            },
      });
    } catch (e) {
      // El lease devuelve la fila a la cola aunque esta escritura falle.
      this.logger.error(
        `Delivery ${row.id} outcome not recorded: ${(e as Error)?.message}`,
      );
    }
    this.logger.warn(
      `E-mail delivery ${row.id} attempt ${row.attempts} ${exhausted ? 'FAILED' : 'retry'}: ${message}`,
    );
    return exhausted ? 'failed' : 'retried';
  }
}

/** Un rechazo del proveedor se lanza para que la fila reintente. */
function delivered(result: EmailResult): DeliveryOutcome {
  if (!result.success) {
    throw new Error(result.error || 'E-mail provider rejected the message');
  }
  return { status: 'sent' };
}

function readyEmail(value: unknown): ReadyEmail | null {
  const { subject, html, text } = (value ?? {}) as Partial<Record<keyof ReadyEmail, unknown>>;
  return typeof subject === 'string' && typeof html === 'string' && typeof text === 'string'
    ? { subject, html, text }
    : null;
}

/** Lo escribe `holdEmail`; las filas de la cola normal no lo llevan. */
function noticeSubject(payload: Prisma.JsonValue): NoticeSubject | null {
  const { subject } = (payload ?? {}) as { subject?: NoticeSubject };
  return subject ?? null;
}

function parsePayload(value: Prisma.JsonValue): NotificationDeliveryPayload {
  const raw =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    title: typeof raw.title === 'string' ? raw.title : 'Aviso',
    body: typeof raw.body === 'string' ? raw.body : '',
    url: typeof raw.url === 'string' ? raw.url : null,
    flow_key: typeof raw.flow_key === 'string' && raw.flow_key ? raw.flow_key : null,
    email: readyEmail(raw.email),
  };
}
