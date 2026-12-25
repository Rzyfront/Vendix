import { Injectable, Logger } from '@nestjs/common';
import { EmailService } from '../../../../email/email.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { NotificationFlowPolicyService } from '../../notifications/flows/notification-flow-policy.service';
import { NoticeSilenceService } from '../../notifications/silence/notice-silence.service';

/** `held`: waits in `notification_deliveries` until the person's silence ends. */
export type WorkflowEmailResult = 'sent' | 'held' | 'skipped' | 'failed';

export interface WorkflowEmailInput {
  storeId: number;
  /** Outbox row of the notice: a retry never queues a held e-mail twice. */
  outboxId: number;
  userId: number;
  instanceId: number;
  /** `<reference> · <stage name>` style subject. */
  subject: string;
  message: string;
  /** Tasks the notice asks to attend; a held e-mail is dropped once all are closed. */
  taskIds?: number[];
}

const NOTIFICATION_TYPE = 'workflow_task';

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Transactional e-mail of Flujos (task assigned, `notify` action, reminders).
 * Preference: a `notification_subscriptions` row for the type `workflow_task`
 * with `email = false` opts the user out; without a row the e-mail is sent.
 * QUI-1196: the store flow of the notice (`workflow_step_notice`) goes first:
 * flow or its e-mail off = no e-mail for anyone in the store.
 * QUI-1395: in the quiet hours or pause of the person the e-mail waits.
 * The caller (outbox) tracks per-recipient delivery so a retry never repeats it.
 */
@Injectable()
export class WorkflowEmailService {
  private readonly logger = new Logger(WorkflowEmailService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly email: EmailService,
    private readonly flow_policy: NotificationFlowPolicyService,
    private readonly silence: NoticeSilenceService,
  ) {}

  /** Admin link of the instance, or `null` when the store has no admin domain. */
  async instanceUrl(storeId: number, instanceId: number): Promise<string | null> {
    try {
      const domain = await this.prisma.withoutScope().domain_settings.findFirst({
        where: { store_id: storeId, app_type: 'STORE_ADMIN', status: 'active' },
        orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
        select: { hostname: true },
      });
      return domain?.hostname
        ? `https://${domain.hostname}/admin/workflows/instances/${instanceId}`
        : null;
    } catch {
      return null;
    }
  }

  async send(input: WorkflowEmailInput): Promise<WorkflowEmailResult> {
    const flow = await this.flow_policy.resolveEmission(input.storeId, NOTIFICATION_TYPE);
    if (!flow.email_enabled) return 'skipped';
    const db = this.prisma.withoutScope();
    const user = await db.users.findFirst({
      where: { id: input.userId },
      select: { email: true, first_name: true },
    });
    if (!user?.email) return 'skipped';
    const preference = await db.notification_subscriptions.findFirst({
      where: { store_id: input.storeId, user_id: input.userId, type: NOTIFICATION_TYPE },
      select: { email: true },
    });
    if (preference && preference.email === false) return 'skipped';

    const url = await this.instanceUrl(input.storeId, input.instanceId);
    const greeting = user.first_name ? `Hola ${escapeHtml(user.first_name)},` : 'Hola,';
    const html =
      `<p>${greeting}</p><p>${escapeHtml(input.message)}</p>` +
      (url ? `<p><a href="${url}">Abrir la solicitud</a></p>` : '');
    const text = `${input.message}${url ? `\n\n${url}` : ''}`;
    const held = await this.silence.holdEmail(
      {
        store_id: input.storeId,
        user_id: input.userId,
        type: NOTIFICATION_TYPE,
        dedupe_key: `workflow_outbox:${input.outboxId}`,
        subject: input.taskIds?.length ? { kind: 'workflow_tasks', ids: input.taskIds } : undefined,
      },
      { subject: input.subject, html, text },
    );
    if (held) return 'held';
    const result = await this.email.sendEmail(user.email, input.subject, html, text);
    if (!result.success) {
      this.logger.warn(`Workflow e-mail to user ${input.userId} failed: ${result.error}`);
      return 'failed';
    }
    return 'sent';
  }
}
