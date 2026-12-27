import { Injectable, Logger } from '@nestjs/common';
import { Prisma, notice_recipient_deliveries } from '@prisma/client';
import { createHash } from 'crypto';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StoreContextRunner } from '../../../../common/context/store-context-runner.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { NotificationFlowPolicyService } from '../flows/notification-flow-policy.service';
import { maskNoticeAddress, visibleNoticeAddress } from './notice-address';
import type { NoticeLinkPayload } from './notice-links.service';
import {
  NoticeProviderRegistry,
  type ExternalNoticeProvider,
  type NoticeContent,
  type NoticeFilters,
  type NoticePayload,
} from './notice-provider.registry';
import { NoticeSenderService } from './notice-sender.service';
import { NoticeTargetsService, isUserAddress } from './notice-targets.service';

export type ClaimedNoticeDelivery = Pick<
  notice_recipient_deliveries,
  'id' | 'store_id' | 'recipient_id' | 'flow_key' | 'source_id' | 'channel' | 'address' | 'payload' | 'attempts'
>;

export type NoticeDeliveryOutcome =
  | { status: 'sent'; provider_message_id?: string }
  | { status: 'skipped'; reason: string }
  /** Horario sin mensajes de la persona: no gasta un intento. */
  | { status: 'wait'; until: Date }
  | { status: 'error'; reason: string; retryable: boolean };

/** Estado de un envío como lo ve la tienda. */
export type NoticeDeliveryState = 'sending' | 'retrying' | 'sent' | 'delivered' | 'failed' | 'skipped';

export interface NoticeDeliveryView {
  id: number;
  recipient_id: number | null;
  name: string | null;
  channel: 'email' | 'whatsapp';
  address: string;
  state: NoticeDeliveryState;
  error: string | null;
  manual: boolean;
  at: Date;
}

/** Límites de un encolado tardío (repaso de avisos que se perdieron). */
export interface NoticeEnqueueLimits {
  /** Solo destinatarios que ya estaban así en ese momento. */
  as_of: Date;
  /** Correos (en minúsculas) que ya recibieron este registro por otra vía. */
  skip_emails: ReadonlySet<string>;
}

/** Entre dos envíos del mismo registro a la misma persona, si el anterior salió. */
export const NOTICE_RESEND_WAIT_MS = 5 * 60_000;

const asObject = (value: Prisma.JsonValue): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Encola, entrega y muestra los envíos de un aviso a destinatarios elegidos. */
@Injectable()
export class NoticeDeliveriesService {
  private readonly logger = new Logger(NoticeDeliveriesService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly registry: NoticeProviderRegistry,
    private readonly targets: NoticeTargetsService,
    private readonly sender: NoticeSenderService,
    private readonly flowPolicy: NotificationFlowPolicyService,
    private readonly storeContext: StoreContextRunner,
  ) {}

  async isEnabled(store_id: number, flow_key: string): Promise<boolean> {
    return (await this.flowPolicy.resolveFlow(store_id, flow_key)).enabled;
  }

  /**
   * Un envío por destinatario confirmado que deba recibir `source_id`. Llamarla
   * dos veces no repite nada: la llave única es (aviso, registro, dirección).
   */
  async enqueue(
    flow_key: string,
    store_id: number,
    source_id: number,
    payload: NoticePayload,
    limits?: NoticeEnqueueLimits,
  ): Promise<number> {
    if (!(await this.isEnabled(store_id, flow_key))) return 0;
    return this.queue(flow_key, store_id, source_id, payload, null, limits);
  }

  /**
   * Correos que recibirán `source_id` por este aviso, ya guardados en la cola.
   * Encola primero (repetirlo no duplica): otro correo automático del mismo
   * registro solo puede omitir a quien ya tiene aquí su envío con reintentos.
   */
  async enqueuedEmails(
    flow_key: string,
    store_id: number,
    source_id: number,
    payload: NoticePayload,
  ): Promise<Set<string>> {
    if (!(await this.isEnabled(store_id, flow_key))) return new Set();
    await this.queue(flow_key, store_id, source_id, payload, null);
    const rows = await this.prisma.notice_recipient_deliveries.findMany({
      where: {
        store_id,
        flow_key,
        source_id,
        channel: 'email',
        requested_by_user_id: null,
        status: { not: 'skipped' },
      },
      select: { address: true },
    });
    return new Set(rows.map((row) => row.address.trim().toLowerCase()));
  }

  /**
   * Reenvío pedido por una persona, a todos o a uno. Quien todavía tiene un
   * envío en camino (o reintentando), o lo recibió hace un momento, se omite;
   * no bloquea a los demás.
   */
  async resend(
    flow_key: string,
    store_id: number,
    source_id: number,
    user_id: number | null,
    recipient_id?: number,
  ): Promise<number> {
    if (!(await this.isEnabled(store_id, flow_key))) {
      throw new VendixHttpException(ErrorCodes.NOTICE_DELIVERY_FLOW_OFF);
    }
    const provider = this.provider(flow_key);
    const last = await this.prisma.notice_recipient_deliveries.findMany({
      where: { store_id, flow_key, source_id },
      orderBy: { id: 'desc' },
      select: { status: true, payload: true, recipient_id: true, sent_at: true },
    });
    const in_progress = new Set(
      last.flatMap((row) => (row.status === 'pending' && row.recipient_id ? [row.recipient_id] : [])),
    );
    if (recipient_id && in_progress.has(recipient_id)) {
      throw new VendixHttpException(ErrorCodes.NOTICE_DELIVERY_IN_PROGRESS);
    }
    const since = Date.now() - NOTICE_RESEND_WAIT_MS;
    const just_sent = new Set(
      last.flatMap((row) =>
        row.status === 'sent' && row.recipient_id && row.sent_at && row.sent_at.getTime() > since
          ? [row.recipient_id]
          : [],
      ),
    );
    if (recipient_id && just_sent.has(recipient_id)) {
      throw new VendixHttpException(ErrorCodes.NOTICE_DELIVERY_WAIT);
    }
    const payload = await provider.resendPayload(store_id, last[0] ? asObject(last[0].payload) : null);
    const queued = await this.queue(flow_key, store_id, source_id, payload, {
      user_id,
      recipient_id,
      skip: new Set([...in_progress, ...just_sent]),
    });
    if (queued === 0) {
      throw new VendixHttpException(
        !recipient_id && in_progress.size > 0
          ? ErrorCodes.NOTICE_DELIVERY_IN_PROGRESS
          : !recipient_id && just_sent.size > 0
            ? ErrorCodes.NOTICE_DELIVERY_WAIT
            : ErrorCodes.NOTICE_DELIVERY_NO_RECIPIENTS,
      );
    }
    return queued;
  }

  private async queue(
    flow_key: string,
    store_id: number,
    source_id: number,
    payload: NoticePayload,
    manual: { user_id: number | null; recipient_id?: number; skip: Set<number> } | null,
    limits?: NoticeEnqueueLimits,
  ): Promise<number> {
    const provider = this.provider(flow_key);
    const source = await provider.loadSource(store_id, source_id);
    if (!source) {
      if (manual) throw new VendixHttpException(ErrorCodes.NOTICE_DELIVERY_SOURCE_INVALID);
      return 0;
    }
    const recipients = (
      await this.prisma.notice_recipients.findMany({
        where: {
          store_id,
          flow_key,
          status: 'active',
          ...(manual?.recipient_id ? { id: manual.recipient_id } : {}),
          ...(limits ? { updated_at: { lte: limits.as_of } } : {}),
        },
        orderBy: { id: 'asc' },
      })
    ).filter(
      (recipient) =>
        !manual?.skip.has(recipient.id) &&
        source.matches(asObject(recipient.filters) as NoticeFilters),
    );
    if (recipients.length === 0) return 0;

    const [targets, previous] = await Promise.all([
      this.targets.resolve(store_id, recipients, provider.adminsOnly(payload), provider.vendix_whatsapp?.permission),
      manual
        ? this.prisma.notice_recipient_deliveries.groupBy({
            by: ['channel', 'address'],
            where: { store_id, flow_key, source_id },
            _count: { _all: true },
          })
        : [],
    ]);
    const sends = new Map<string, number>(
      previous.map((row): [string, number] => [`${row.channel}:${row.address}`, row._count._all]),
    );

    const rows: Prisma.notice_recipient_deliveriesCreateManyInput[] = [];
    for (const recipient of recipients) {
      const target = targets.get(recipient.id)!;
      const reason = target.blocked;
      if (reason && manual) continue;
      const address = target.address || recipient.address;
      if (recipient.channel === 'email' && limits?.skip_emails.has(address)) continue;
      const hash = createHash('sha256').update(address).digest('hex').slice(0, 40);
      // El primer envío usa la misma llave a mano o automático: si los dos
      // coinciden, el índice único deja uno solo.
      const before = sends.get(`${recipient.channel}:${address}`) ?? 0;
      const turn = before > 0 ? `:r${before + 1}` : '';
      rows.push({
        store_id,
        flow_key,
        source_id,
        recipient_id: recipient.id,
        channel: recipient.channel,
        address,
        dedupe_key: `${source_id}:${recipient.channel}:${hash}${turn}`,
        payload: payload as Prisma.InputJsonValue,
        requested_by_user_id: manual?.user_id ?? null,
        ...(reason ? { status: 'skipped' as const, error: reason } : {}),
      });
    }
    if (rows.length === 0) return 0;
    const { count } = await this.prisma.notice_recipient_deliveries.createMany({
      data: rows,
      skipDuplicates: true,
    });
    return count;
  }

  /**
   * Manda una fila ya reclamada. Vuelve a comprobar todo lo que pudo cambiar
   * desde que se encoló: aviso encendido, destinatario confirmado y permitido.
   */
  async deliver(
    row: ClaimedNoticeDelivery,
    contents: Map<string, Promise<NoticeContent>> = new Map(),
  ): Promise<NoticeDeliveryOutcome> {
    const provider = this.provider(row.flow_key);
    if (!(await this.isEnabled(row.store_id, row.flow_key))) {
      return { status: 'skipped', reason: 'La tienda apagó este envío.' };
    }
    const recipient = row.recipient_id
      ? await this.prisma.notice_recipients.findFirst({
          where: { id: row.recipient_id, store_id: row.store_id, status: 'active' },
        })
      : null;
    if (!recipient) return { status: 'skipped', reason: 'Ya no está en la lista de destinatarios.' };

    const target = (
      await this.targets.resolve(
        row.store_id,
        [recipient],
        provider.adminsOnly(asObject(row.payload)),
        provider.vendix_whatsapp?.permission,
      )
    ).get(recipient.id)!;
    if (target.blocked) return { status: 'skipped', reason: target.blocked };
    if (target.wait_until) return { status: 'wait', until: target.wait_until };

    const key = `${row.flow_key}|${row.store_id}|${row.source_id}`;
    let pending = contents.get(key);
    if (!pending) {
      pending = this.content(provider, row.store_id, row.source_id);
      // Una lectura fallida no se recuerda: la siguiente fila vuelve a intentar.
      pending.catch(() => contents.delete(key));
      contents.set(key, pending);
    }
    const result = await this.sender.sendNotice(
      provider,
      {
        store_id: row.store_id,
        recipient_id: recipient.id,
        channel: row.channel,
        address: target.address,
        vendix: target.vendix,
      },
      await pending,
      { kind: 'detail', store_id: row.store_id, id: row.id },
    );
    return result.sent
      ? { status: 'sent', provider_message_id: result.provider_message_id }
      : { status: 'error', reason: result.error ?? 'No se pudo enviar.', retryable: result.retryable };
  }

  /** Detalle que abre un enlace ya verificado; `null` si dejó de ser válido. */
  async detail(link: NoticeLinkPayload): Promise<NoticeContent | null> {
    const recipientWhere = { store_id: link.store_id, status: 'active' as const };
    if (link.kind === 'sample') {
      const recipient = await this.prisma.notice_recipients.findFirst({
        where: { ...recipientWhere, id: link.id },
        select: { flow_key: true },
      });
      const provider = recipient && this.registry.get(recipient.flow_key);
      return provider ? this.content(provider, link.store_id, null) : null;
    }
    if (link.kind !== 'detail') return null;
    const row = await this.prisma.notice_recipient_deliveries.findFirst({
      where: { id: link.id, store_id: link.store_id, status: { not: 'skipped' }, recipient: recipientWhere },
      select: { flow_key: true, source_id: true },
    });
    const provider = row && this.registry.get(row.flow_key);
    return provider ? this.content(provider, link.store_id, row.source_id) : null;
  }

  /** Envíos de un registro, el último de cada destinatario primero. */
  async list(store_id: number, flow_key: string, source_id: number): Promise<NoticeDeliveryView[]> {
    const rows = await this.prisma.notice_recipient_deliveries.findMany({
      where: { store_id, flow_key, source_id },
      orderBy: { id: 'desc' },
      take: 100,
      include: { recipient: { select: { name: true, address: true, user: { select: { first_name: true, last_name: true } } } } },
    });
    return rows.map((row) => ({
      id: row.id,
      recipient_id: row.recipient_id,
      name: recipientName(row.recipient),
      channel: row.channel,
      // El celular que conectó una persona es suyo: ni quien administra lo ve completo.
      address:
        row.channel === 'whatsapp' && row.recipient && isUserAddress(row.recipient.address)
          ? maskNoticeAddress('whatsapp', isUserAddress(row.address) ? '' : row.address)
          : visibleNoticeAddress(row.channel, row.address),
      state: deliveryState(row),
      error: row.error,
      manual: row.requested_by_user_id !== null,
      at: row.delivered_at ?? row.sent_at ?? row.created_at,
    }));
  }

  /** Contenido leído en el contexto de su tienda (la cola y el enlace no tienen petición). */
  content(
    provider: ExternalNoticeProvider,
    store_id: number,
    source_id: number | null,
  ): Promise<NoticeContent> {
    return this.storeContext.runInStoreContext(store_id, () => provider.content(store_id, source_id));
  }

  provider(flow_key: string): ExternalNoticeProvider {
    const provider = this.registry.get(flow_key);
    if (!provider) throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_FLOW_INVALID);
    return provider;
  }
}

export function recipientName(
  recipient: {
    name: string | null;
    user: { first_name: string | null; last_name: string | null } | null;
  } | null,
): string | null {
  const person = `${recipient?.user?.first_name ?? ''} ${recipient?.user?.last_name ?? ''}`.trim();
  return recipient?.name || person || null;
}

export function deliveryState(
  row: Pick<notice_recipient_deliveries, 'status' | 'error' | 'delivered_at'>,
): NoticeDeliveryState {
  if (row.status === 'pending') return row.error ? 'retrying' : 'sending';
  if (row.status === 'sent') return row.delivered_at ? 'delivered' : 'sent';
  return row.status;
}
