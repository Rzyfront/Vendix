import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma, notice_recipients } from '@prisma/client';
import { isEmail } from 'class-validator';
import type Redis from 'ioredis';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { RequestContextService } from '@common/context/request-context.service';
import { AuditAction, AuditService } from '../../../../common/audit/audit.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { normalizeE164 } from '../../../../messaging/utils/sms.util';
import { TEMPLATES_PERMISSIONS } from '../../templates/templates-permissions.constant';
import {
  acquireDailyTest,
  acquireNotificationTestSlot,
  releaseDailyTest,
  releaseNotificationTestSlot,
} from '../notification-test-cooldown';
import { maskNoticeAddress, visibleNoticeAddress } from './notice-address';
import {
  NoticeDeliveriesService,
  deliveryState,
  recipientName,
  type NoticeDeliveryState,
} from './notice-deliveries.service';
import type { NoticeLinkPayload } from './notice-links.service';
import { NOTICE_CONFIRMATION_TEMPLATE } from './notice-messages';
import type { ExternalNoticeProvider } from './notice-provider.registry';
import { NoticeSenderService } from './notice-sender.service';
import { NoticeTargetsService, isUserAddress, userAddress } from './notice-targets.service';
import { VendixWhatsappNoticeChannel } from './vendix-whatsapp-notice.channel';
import {
  NOTICE_WHATSAPP_CHANNEL,
  type NoticeWhatsappChannel,
  type NoticeWhatsappResult,
  type NoticeWhatsappStatus,
} from './notice-whatsapp.channel';
import type { CreateNoticeRecipientDto } from './dto/notice-recipients.dto';

export const NOTICE_MAX_RECIPIENTS = 20;
/** Entre dos confirmaciones a la misma dirección. */
export const NOTICE_CONFIRMATION_WAIT_MS = 10 * 60_000;
/** Confirmaciones sin respuesta a una misma dirección. */
export const NOTICE_CONFIRMATION_MAX = 5;
/** Confirmaciones de una tienda en 24 horas: nadie usa esto para escribirle a desconocidos. */
export const NOTICE_CONFIRMATIONS_PER_DAY = 30;

export interface NoticeRecipientView {
  id: number;
  channel: 'email' | 'whatsapp';
  user_id: number | null;
  name: string | null;
  address: string;
  status: 'pending' | 'active' | 'opted_out';
  confirmation_sent_at: Date | null;
  confirmation_error: string | null;
  filters: Record<string, unknown>;
  last_delivery: { state: NoticeDeliveryState; error: string | null; at: Date } | null;
  /** Por qué hoy no le llegaría aunque esté activo; `null` = le llega. */
  blocked: string | null;
}

export interface NoticeRecipientsView {
  flow_key: string;
  recipients: NoticeRecipientView[];
  max_recipients: number;
  filter_options: Record<string, unknown>;
  whatsapp: NoticeWhatsappStatus;
  /** Se puede elegir el WhatsApp de Vendix para el personal (QUI-1380). */
  vendix_whatsapp: { available: boolean };
}

const withUser = {
  user: {
    select: {
      first_name: true,
      last_name: true,
      email: true,
      platform_whatsapp_links: { where: { status: 'active' }, select: { phone: true } },
    },
  },
} as const;
type RecipientRow = Prisma.notice_recipientsGetPayload<{ include: typeof withUser }>;

/** Destinatarios que la tienda elige para un aviso: alta, confirmación, prueba y baja. */
@Injectable()
export class NoticeRecipientsService {
  private readonly logger = new Logger(NoticeRecipientsService.name);
  private readonly lastTest = new Map<string, number>();
  private readonly testsToday = new Map<string, number>();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly deliveries: NoticeDeliveriesService,
    private readonly targets: NoticeTargetsService,
    private readonly sender: NoticeSenderService,
    @Inject(NOTICE_WHATSAPP_CHANNEL) private readonly whatsapp: NoticeWhatsappChannel,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly audit: AuditService,
    @Optional() private readonly vendix?: VendixWhatsappNoticeChannel,
  ) {}

  async list(flow_key: string): Promise<NoticeRecipientsView> {
    const { store_id } = this.context();
    const provider = this.deliveries.provider(flow_key);
    const [rows, filter_options, whatsapp, vendix_available] = await Promise.all([
      this.prisma.notice_recipients.findMany({
        where: { store_id, flow_key, status: { not: 'removed' } },
        orderBy: { id: 'asc' },
        include: withUser,
      }),
      provider.filterOptions(store_id),
      this.whatsapp.status(store_id, this.templates(provider)),
      this.vendix?.available(store_id, provider),
    ]);
    const [last, blocked] = await Promise.all([
      this.lastDeliveries(store_id, rows.map((row) => row.id)),
      this.blockedToday(store_id, provider, rows),
    ]);
    return {
      flow_key,
      recipients: rows.map((row) => this.toView(row, last.get(row.id) ?? null, blocked.get(row.id) ?? null)),
      max_recipients: NOTICE_MAX_RECIPIENTS,
      filter_options,
      whatsapp,
      vendix_whatsapp: { available: vendix_available === true },
    };
  }

  async create(dto: CreateNoticeRecipientDto): Promise<NoticeRecipientView> {
    const { store_id, user_id: author } = this.context();
    const provider = this.deliveries.provider(dto.flow_key);
    const filters = await provider.normalizeFilters(store_id, dto.filters ?? {});
    const target = await this.newTarget(store_id, provider, dto);
    const key = { store_id, flow_key: dto.flow_key, channel: target.channel, address: target.address };

    const [previous, total] = await Promise.all([
      this.prisma.notice_recipients.findUnique({ where: { store_id_flow_key_channel_address: key } }),
      this.prisma.notice_recipients.count({
        where: { store_id, flow_key: dto.flow_key, status: { not: 'removed' } },
      }),
    ]);
    if (previous && ['pending', 'active'].includes(previous.status)) {
      throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_EXISTS);
    }
    if (previous?.status !== 'opted_out' && total >= NOTICE_MAX_RECIPIENTS) {
      throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_LIMIT);
    }
    // El personal de la tienda recibe de una vez; un ajeno, o quien pidió no
    // recibir más, tiene que aceptar primero.
    const trusted = target.user_id !== null && !previous?.opted_out_at;
    if (!trusted) await this.assertCanConfirm(store_id, previous);

    const data = {
      user_id: target.user_id,
      name: dto.name?.replace(/\s+/g, ' ').trim() || null,
      filters: filters as Prisma.InputJsonValue,
      status: trusted ? ('active' as const) : ('pending' as const),
      confirmed_at: trusted ? new Date() : null,
      confirmation_error: null,
      created_by_user_id: author,
    };
    let row: notice_recipients;
    try {
      row = previous
        ? await this.prisma.notice_recipients.update({ where: { id: previous.id }, data })
        : await this.prisma.notice_recipients.create({ data: { ...key, ...data } });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_EXISTS);
      }
      throw error;
    }
    await this.log(AuditAction.CREATE, row);
    if (!trusted) {
      // Si hace un momento ya se le escribió, ese enlace sigue sirviendo.
      if (await this.claimConfirmation(row)) await this.sendConfirmation(provider, row);
    }
    return this.view(store_id, row.id);
  }

  async updateFilters(id: number, raw: Record<string, unknown>): Promise<NoticeRecipientView> {
    const { store_id } = this.context();
    const row = await this.findOrFail(store_id, id);
    const filters = await this.deliveries.provider(row.flow_key).normalizeFilters(store_id, raw);
    await this.prisma.notice_recipients.updateMany({
      where: { id, store_id },
      data: { filters: filters as Prisma.InputJsonValue },
    });
    return this.view(store_id, id);
  }

  async remove(id: number): Promise<void> {
    const { store_id } = this.context();
    const row = await this.findOrFail(store_id, id);
    await this.prisma.notice_recipients.updateMany({
      where: { id, store_id },
      data: { status: 'removed' },
    });
    await this.log(AuditAction.DELETE, row);
  }

  async resendConfirmation(id: number): Promise<NoticeRecipientView> {
    const { store_id } = this.context();
    const row = await this.findOrFail(store_id, id);
    if (row.status !== 'pending') throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_NOT_FOUND);
    await this.assertCanConfirm(store_id, row);
    if (!(await this.claimConfirmation(row))) {
      throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_CONFIRMATION_WAIT);
    }
    await this.sendConfirmation(this.deliveries.provider(row.flow_key), row);
    return this.view(store_id, id);
  }

  /** «Enviar prueba»: el aviso con datos de ejemplo, a un destinatario confirmado. */
  async test(id: number): Promise<{ sent: boolean; error: string | null }> {
    const { store_id, user_id } = this.context();
    const row = await this.findOrFail(store_id, id);
    if (row.status !== 'active') throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_NOT_CONFIRMED);
    const provider = this.deliveries.provider(row.flow_key);
    const target = (
      await this.targets.resolve(store_id, [row], false, provider.vendix_whatsapp?.permission)
    ).get(row.id)!;
    if (target.blocked) return { sent: false, error: target.blocked };

    const now = Date.now();
    const slot = `notice-recipients:test:${store_id}:${row.id}`;
    if (!(await acquireNotificationTestSlot(this.redis, this.lastTest, this.logger, slot, now))) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_TEST_RATE_LIMITED);
    }
    if (!(await acquireDailyTest(this.redis, this.testsToday, this.logger, row.channel, store_id, now))) {
      await releaseNotificationTestSlot(this.redis, this.lastTest, this.logger, slot);
      throw new VendixHttpException(
        row.channel === 'whatsapp'
          ? ErrorCodes.NOTIFICATION_TEST_DAILY_LIMIT
          : ErrorCodes.NOTIFICATION_TEST_EMAIL_DAILY_LIMIT,
      );
    }
    let result: NoticeWhatsappResult | null = null;
    try {
      result = await this.sender.sendNotice(
        provider,
        {
          store_id,
          recipient_id: row.id,
          channel: row.channel,
          address: target.address,
          vendix: target.vendix,
        },
        await this.deliveries.content(provider, store_id, null),
        { kind: 'sample', store_id, id: row.id },
        { test: true },
      );
    } finally {
      if (!result?.sent) {
        await releaseDailyTest(this.redis, this.testsToday, this.logger, row.channel, store_id, now);
      }
    }
    await this.audit.log({
      userId: user_id,
      storeId: store_id,
      action: AuditAction.CUSTOM,
      resource: 'notice_recipient_test',
      resourceId: row.id,
      newValues: { flow_key: row.flow_key, channel: row.channel, sent: result.sent },
    });
    return { sent: result.sent, error: result.sent ? null : (result.error ?? 'No se pudo enviar.') };
  }

  /** Crea y manda a aprobar las plantillas de WhatsApp que falten. */
  async prepareWhatsapp(flow_key: string): Promise<NoticeWhatsappStatus> {
    const { store_id } = this.context();
    this.requireTemplatePermission();
    const templates = this.templates(this.deliveries.provider(flow_key));
    if ((await this.whatsapp.status(store_id, templates)).state === 'not_connected') {
      throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_WHATSAPP_NOT_READY);
    }
    await this.whatsapp.prepare(store_id, templates);
    return this.whatsapp.status(store_id, templates);
  }

  // ------------------------------------------------------- enlaces públicos

  /** Qué pregunta la página del enlace; `null` si ya no aplica. */
  async publicInfo(
    link: NoticeLinkPayload,
  ): Promise<{ store_name: string; what: string; status: string } | null> {
    const row = await this.prisma.notice_recipients.findFirst({
      where: { id: link.id, store_id: link.store_id },
      select: { flow_key: true, status: true, store: { select: { name: true } } },
    });
    if (!row) return null;
    return {
      store_name: row.store.name,
      what: this.deliveries.provider(row.flow_key).what,
      status: row.status,
    };
  }

  /** `true` si quedó confirmado (también si ya lo estaba). */
  async confirm(link: NoticeLinkPayload): Promise<boolean> {
    if (link.kind !== 'confirm') return false;
    const where = { id: link.id, store_id: link.store_id };
    const { count } = await this.prisma.notice_recipients.updateMany({
      where: { ...where, status: 'pending' },
      data: {
        status: 'active',
        confirmed_at: new Date(),
        opted_out_at: null,
        confirmation_count: 0,
        confirmation_error: null,
      },
    });
    if (count > 0) return true;
    return (await this.prisma.notice_recipients.count({ where: { ...where, status: 'active' } })) > 0;
  }

  async stop(link: NoticeLinkPayload): Promise<boolean> {
    if (link.kind !== 'stop') return false;
    const where = { id: link.id, store_id: link.store_id };
    const opted_out_at = new Date();
    await this.prisma.notice_recipients.updateMany({
      where: { ...where, status: { in: ['pending', 'active'] } },
      data: { status: 'opted_out', opted_out_at },
    });
    // Ya estaba fuera de la lista: se recuerda igual que no quiere recibirlo.
    await this.prisma.notice_recipients.updateMany({
      where: { ...where, status: 'removed', opted_out_at: null },
      data: { opted_out_at },
    });
    return (await this.prisma.notice_recipients.count({ where })) > 0;
  }

  // ---------------------------------------------------------------- helpers

  private async newTarget(
    store_id: number,
    provider: ExternalNoticeProvider,
    dto: CreateNoticeRecipientDto,
  ): Promise<{ channel: 'email' | 'whatsapp'; address: string; user_id: number | null }> {
    if (dto.user_id) {
      const person = await this.targets.staffMember(store_id, dto.user_id);
      if (!person?.email) throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_USER_INVALID);
      if (dto.channel === 'whatsapp') {
        if (!(await this.vendix?.available(store_id, provider))) {
          throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_UNAVAILABLE);
        }
        if (!(await this.vendix?.isLinked(person.user_id))) {
          throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_LINKED);
        }
        return { channel: 'whatsapp', address: userAddress(person.user_id), user_id: person.user_id };
      }
      return { channel: 'email', address: userAddress(person.user_id), user_id: person.user_id };
    }
    if (dto.channel === 'whatsapp') {
      const phone = normalizeE164(dto.address);
      if (!phone) throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_ADDRESS_INVALID);
      const { state } = await this.whatsapp.status(store_id, this.templates(provider));
      if (state !== 'ready') throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_WHATSAPP_NOT_READY);
      return { channel: 'whatsapp', address: phone, user_id: null };
    }
    const email = dto.address?.trim().toLowerCase() ?? '';
    if (!isEmail(email)) throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_ADDRESS_INVALID);
    const staff_id = await this.targets.staffByEmail(store_id, email);
    return staff_id
      ? { channel: 'email', address: userAddress(staff_id), user_id: staff_id }
      : { channel: 'email', address: email, user_id: null };
  }

  private async assertCanConfirm(
    store_id: number,
    row: Pick<notice_recipients, 'confirmation_count'> | null,
  ): Promise<void> {
    const today = await this.prisma.notice_recipients.count({
      where: { store_id, confirmation_sent_at: { gt: new Date(Date.now() - 86_400_000) } },
    });
    if (today >= NOTICE_CONFIRMATIONS_PER_DAY || (row?.confirmation_count ?? 0) >= NOTICE_CONFIRMATION_MAX) {
      throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_CONFIRMATION_LIMIT);
    }
  }

  /** Reclama el turno en un solo UPDATE: dos clics no mandan dos mensajes. */
  private async claimConfirmation(row: Pick<notice_recipients, 'id' | 'store_id'>): Promise<boolean> {
    const now = Date.now();
    const { count } = await this.prisma.notice_recipients.updateMany({
      where: {
        id: row.id,
        store_id: row.store_id,
        status: 'pending',
        confirmation_count: { lt: NOTICE_CONFIRMATION_MAX },
        OR: [
          { confirmation_sent_at: null },
          { confirmation_sent_at: { lt: new Date(now - NOTICE_CONFIRMATION_WAIT_MS) } },
        ],
      },
      data: {
        confirmation_sent_at: new Date(now),
        confirmation_count: { increment: 1 },
        confirmation_error: null,
        confirmation_message_id: null,
      },
    });
    return count > 0;
  }

  /** Nunca lanza: si no salió, la fila lo dice y se puede repetir. */
  private async sendConfirmation(provider: ExternalNoticeProvider, row: notice_recipients): Promise<void> {
    let result: NoticeWhatsappResult;
    try {
      // El personal que se dio de baja vuelve a aceptar desde su correo.
      const by_whatsapp = row.channel === 'whatsapp' && isUserAddress(row.address);
      const channel = by_whatsapp ? ('email' as const) : row.channel;
      const target = (
        await this.targets.resolve(row.store_id, [{ ...row, channel }], false)
      ).get(row.id)!;
      result = target.blocked
        ? { sent: false, retryable: false, error: target.blocked }
        : await this.sender.sendConfirmation(provider, {
            store_id: row.store_id,
            recipient_id: row.id,
            channel,
            address: target.address,
          }, { by_whatsapp });
    } catch (error) {
      this.logger.error(`Notice confirmation ${row.id} failed: ${(error as Error)?.message}`);
      result = { sent: false, retryable: true };
    }
    await this.prisma.notice_recipients.updateMany({
      where: { id: row.id, store_id: row.store_id },
      data: result.sent
        ? { confirmation_message_id: result.provider_message_id ?? null }
        : {
            confirmation_error: result.error ?? 'No se pudo enviar la confirmación.',
            confirmation_sent_at: null,
          },
    });
  }

  private async lastDeliveries(store_id: number, ids: number[]) {
    if (ids.length === 0) return new Map<number, NoticeRecipientView['last_delivery']>();
    const latest = await this.prisma.notice_recipient_deliveries.groupBy({
      by: ['recipient_id'],
      where: { store_id, recipient_id: { in: ids }, status: { not: 'skipped' } },
      _max: { id: true },
    });
    const rows = await this.prisma.notice_recipient_deliveries.findMany({
      where: { id: { in: latest.flatMap((row) => (row._max.id ? [row._max.id] : [])) } },
    });
    return new Map(
      rows.map((row) => [
        row.recipient_id as number,
        { state: deliveryState(row), error: row.error, at: row.delivered_at ?? row.sent_at ?? row.created_at },
      ]),
    );
  }

  private async view(store_id: number, id: number): Promise<NoticeRecipientView> {
    const row = await this.prisma.notice_recipients.findFirst({
      where: { id, store_id },
      include: withUser,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_NOT_FOUND);
    const [last, blocked] = await Promise.all([
      this.lastDeliveries(store_id, [id]),
      this.blockedToday(store_id, this.deliveries.provider(row.flow_key), [row]),
    ]);
    return this.toView(row, last.get(id) ?? null, blocked.get(id) ?? null);
  }

  /** Lo mismo que frena un envío real, con los ajustes que la tienda tiene hoy. */
  private async blockedToday(
    store_id: number,
    provider: ExternalNoticeProvider,
    rows: RecipientRow[],
  ): Promise<Map<number, string | null>> {
    const active = rows.filter((row) => row.status === 'active');
    if (active.length === 0) return new Map();
    const payload = await provider.resendPayload(store_id, null);
    const targets = await this.targets.resolve(
      store_id,
      active,
      provider.adminsOnly(payload),
      provider.vendix_whatsapp?.permission,
    );
    return new Map([...targets].map(([id, target]) => [id, target.blocked]));
  }

  private toView(
    row: RecipientRow,
    last_delivery: NoticeRecipientView['last_delivery'],
    blocked: string | null,
  ): NoticeRecipientView {
    return {
      id: row.id,
      channel: row.channel,
      user_id: row.user_id,
      name: recipientName(row),
      address:
        row.channel === 'whatsapp' && isUserAddress(row.address)
          ? maskNoticeAddress('whatsapp', row.user?.platform_whatsapp_links?.[0]?.phone ?? '')
          : visibleNoticeAddress(
              row.channel,
              isUserAddress(row.address) ? (row.user?.email ?? '') : row.address,
            ),
      status: row.status as NoticeRecipientView['status'],
      confirmation_sent_at: row.confirmation_sent_at,
      confirmation_error: row.confirmation_error,
      filters: (row.filters ?? {}) as Record<string, unknown>,
      last_delivery,
      blocked,
    };
  }

  private async findOrFail(store_id: number, id: number): Promise<notice_recipients> {
    const row = await this.prisma.notice_recipients.findFirst({
      where: { id, store_id, status: { not: 'removed' } },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_NOT_FOUND);
    return row;
  }

  /** Quién agregó o quitó a quién, con la dirección enmascarada. */
  private async log(action: AuditAction, row: notice_recipients): Promise<void> {
    const values = {
      flow_key: row.flow_key,
      channel: row.channel,
      to: isUserAddress(row.address)
        ? row.address
        : maskNoticeAddress(row.channel, row.address),
    };
    await this.audit.log({
      userId: this.context().user_id,
      storeId: row.store_id,
      action,
      resource: 'notice_recipients',
      resourceId: row.id,
      ...(action === AuditAction.DELETE ? { oldValues: values } : { newValues: values }),
    });
  }

  private templates(provider: ExternalNoticeProvider) {
    return [NOTICE_CONFIRMATION_TEMPLATE, provider.whatsapp_template];
  }

  private requireTemplatePermission(): void {
    const context = RequestContextService.getContext();
    if (context?.is_super_admin) return;
    const granted = context?.permissions ?? [];
    if (!['store:social_sales:manage', TEMPLATES_PERMISSIONS.MANAGE].some((name) => granted.includes(name))) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        'Mandar plantillas de WhatsApp a aprobación requiere el permiso store:social_sales:manage.',
      );
    }
  }

  private context(): { store_id: number; user_id: number } {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context.user_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return { store_id: context.store_id, user_id: context.user_id };
  }
}
