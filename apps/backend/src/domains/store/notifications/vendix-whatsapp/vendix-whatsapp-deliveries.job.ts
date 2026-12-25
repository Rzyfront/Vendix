import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  VendixWhatsappSendOutcome,
  VendixWhatsappSenderService,
} from '../../../../vendix-whatsapp/sender/vendix-whatsapp-sender.service';
import { VendixWhatsappStoresService } from '../../../../vendix-whatsapp/stores/vendix-whatsapp-stores.service';
import { VendixWhatsappTemplatesService } from '../../../../vendix-whatsapp/templates/vendix-whatsapp-templates.service';
import { VendixWhatsappTemplateKey } from '../../../../vendix-whatsapp/templates/vendix-whatsapp-templates';
import { VendixWhatsappUsageService } from '../../../../vendix-whatsapp/usage/vendix-whatsapp-usage.service';
import {
  DELIVERY_ABANDONED_ERROR,
  DELIVERY_BACKOFF_MINUTES,
  DELIVERY_BATCH,
  DELIVERY_CYCLE_BUDGET_MS,
  DELIVERY_LEASE_MINUTES,
  DELIVERY_MAX_ATTEMPTS,
} from '../notification-deliveries.job';
import { NotificationsService } from '../notifications.service';
import { NoticeSilenceService } from '../silence/notice-silence.service';
import { HELD_BY_SILENCE } from '../silence/notice-silence.util';
import { VendixWhatsappContentService } from './vendix-whatsapp-content.service';
import { VendixWhatsappEligibilityService } from './vendix-whatsapp-eligibility.service';
import { CASH_CLOSE_FLOW, CASH_CLOSE_PREFERENCE, VendixWhatsappNotice, digestText, noticeOfFlow } from './vendix-whatsapp-notices';

/** Marca (`error`) de una fila que esperó el fin del horario sin mensajes. */
export const HELD_BY_QUIET_HOURS = HELD_BY_SILENCE;
/** Marca de la diferencia de caja que espera saber si el cierre completo sale. */
export const WAITING_FOR_CLOSE = 'Espera el cierre completo';
const WAITING_FOR_CLOSE_MS = 2 * 60_000;
/** Un aviso más viejo ya no informa: se descarta en vez de llegar tarde. */
export const DELIVERY_MAX_AGE_MS = 24 * 3_600_000;
/** El que esperó por el silencio de la persona puede sumar horario y pausa. */
export const HELD_MAX_AGE_MS = 2 * DELIVERY_MAX_AGE_MS;

interface ClaimedRow {
  id: number;
  store_id: number;
  user_id: number;
  payload: Prisma.JsonValue;
  attempts: number;
  created_at: Date;
  error: string | null;
}

interface ReadyRow {
  row: ClaimedRow;
  notice: VendixWhatsappNotice;
  detail: string;
  path: string;
  link_id: number;
  to: string;
}

type Prepared = { status: 'ready'; ready: ReadyRow } | { status: 'closed' };

const CLAIM_COLUMNS = Prisma.sql`id, store_id, user_id, payload, attempts, created_at, error`;

/**
 * Entrega los avisos del WhatsApp de Vendix. Mismo mecanismo que
 * `NotificationDeliveriesJob` (solo en el worker, lease y `SKIP LOCKED`), que
 * a su vez solo toma el correo: ninguno ve las filas del otro.
 */
@Injectable()
export class VendixWhatsappDeliveriesJob {
  private readonly logger = new Logger(VendixWhatsappDeliveriesJob.name);
  private running = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly stores: VendixWhatsappStoresService,
    private readonly eligibility: VendixWhatsappEligibilityService,
    private readonly content: VendixWhatsappContentService,
    private readonly templates: VendixWhatsappTemplatesService,
    private readonly sender: VendixWhatsappSenderService,
    private readonly usage: VendixWhatsappUsageService,
    private readonly notifications: NotificationsService,
    private readonly silence: NoticeSilenceService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const started = Date.now();
    try {
      while (Date.now() - started < DELIVERY_CYCLE_BUDGET_MS) {
        if ((await this.dispatchBatch()) === 0) break;
      }
    } catch (error) {
      this.logger.error(`Vendix WhatsApp deliveries failed: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  async dispatchBatch(now = new Date()): Promise<number> {
    await this.prisma.notification_deliveries.updateMany({
      where: {
        status: 'pending',
        channel: 'vendix_whatsapp',
        attempts: { gte: DELIVERY_MAX_ATTEMPTS },
        next_attempt_at: { lte: now },
      },
      data: { status: 'failed', error: DELIVERY_ABANDONED_ERROR },
    });
    const rows = await this.claim();
    const done = new Set<number>();
    for (const row of rows) {
      if (done.has(row.id)) continue;
      const group = [row];
      if (row.error === HELD_BY_QUIET_HOURS) {
        const same = (other: ClaimedRow) =>
          other.id !== row.id &&
          other.error === HELD_BY_QUIET_HOURS &&
          other.store_id === row.store_id &&
          other.user_id === row.user_id;
        group.push(...rows.filter(same), ...(await this.claimHeld(row.store_id, row.user_id)));
      }
      group.forEach((item) => done.add(item.id));
      await this.deliver(group, now);
    }
    return rows.length;
  }

  private claim(): Promise<ClaimedRow[]> {
    return this.claimWhere(Prisma.empty, DELIVERY_BATCH);
  }

  /** El resto de lo que esperó la misma persona en esa tienda: va en un solo mensaje. */
  private claimHeld(store_id: number, user_id: number): Promise<ClaimedRow[]> {
    return this.claimWhere(
      Prisma.sql`AND store_id = ${store_id}::int AND user_id = ${user_id}::int AND error = ${HELD_BY_QUIET_HOURS}`,
      500,
    );
  }

  private claimWhere(filter: Prisma.Sql, limit: number): Promise<ClaimedRow[]> {
    return this.prisma.$queryRaw<ClaimedRow[]>(Prisma.sql`
      UPDATE notification_deliveries SET
        attempts = attempts + 1,
        next_attempt_at = now() + ${Prisma.raw(`interval '${DELIVERY_LEASE_MINUTES} minutes'`)},
        updated_at = now()
      WHERE id IN (
        SELECT id FROM notification_deliveries
        WHERE status = 'pending'
          AND channel = 'vendix_whatsapp'
          AND next_attempt_at <= now()
          AND attempts < ${Prisma.raw(String(DELIVERY_MAX_ATTEMPTS))}
          ${filter}
        ORDER BY next_attempt_at, id
        LIMIT ${limit}::int
        FOR UPDATE SKIP LOCKED
      )
      RETURNING ${CLAIM_COLUMNS}`);
  }

  private async deliver(group: ClaimedRow[], now: Date): Promise<void> {
    const ready: ReadyRow[] = [];
    try {
      for (const row of group) {
        const prepared = await this.prepare(row, now);
        if (prepared.status === 'ready') ready.push(prepared.ready);
      }
      if (ready.length === 0) return;
      await this.finish(ready, await this.send(ready), now);
    } catch (error) {
      // Lo ya cerrado no vuelve: `retry` solo toca filas pendientes.
      await this.retry(group, (error as Error)?.message ?? 'error', now);
    }
  }

  /** Vuelve a revisar todo: entre encolar y enviar pudo cambiar (S8). */
  private async prepare(row: ClaimedRow, now: Date): Promise<Prepared> {
    const payload = parsePayload(row.payload);
    const notice = noticeOfFlow(payload.flow_key);
    if (!notice || !payload.flow_key) return this.skip(row, 'Aviso desconocido');
    const max_age = row.error === HELD_BY_QUIET_HOURS ? HELD_MAX_AGE_MS : DELIVERY_MAX_AGE_MS;
    if (now.getTime() - row.created_at.getTime() > max_age) {
      return this.skip(row, 'El aviso es de hace más de un día');
    }
    // Apagado = se cancela; al encender de nuevo no llegan avisos viejos.
    if (!(await this.stores.isOn(row.store_id))) return this.skip(row, 'Canal apagado');
    const eligible = await this.eligibility.check(row.store_id, row.user_id, notice, payload.flow_key);
    if (!eligible.ok) return this.skip(row, eligible.reason);
    const until = await this.silence.whatsappSilentUntil(row.store_id, eligible.link, now);
    // «Enviar siempre» en su horario sin mensajes sale ya si el cierre espera al
    // final; si el cierre también sale ya, ese mensaje dice la diferencia.
    const urgent = eligible.always && until !== null;
    const close =
      notice.key === 'cash_discrepancy' && (!urgent || (await this.closeIsAlways(row)))
        ? await this.closeStatus(row, payload.data)
        : null;
    if (close === 'sent') return this.skip(row, 'Ya recibe el cierre completo por aquí');

    if (until && !eligible.always) return this.hold(row, until, HELD_BY_QUIET_HOURS);
    // Aún puede fallar: si el cierre no sale, la diferencia sí.
    if (close === 'pending') {
      return this.hold(row, new Date(now.getTime() + WAITING_FOR_CLOSE_MS), WAITING_FOR_CLOSE);
    }

    const content = await this.content.build(
      row.store_id,
      notice.key,
      payload.data,
      eligible.permissions,
    );
    if (!content) return this.skip(row, 'Lo que originó el aviso ya no existe');
    return {
      status: 'ready',
      ready: { row, notice, ...content, link_id: eligible.link.id, to: eligible.link.phone },
    };
  }

  /** Esperar no gasta un intento. */
  private async hold(row: ClaimedRow, until: Date, reason: string): Promise<Prepared> {
    await this.prisma.notification_deliveries.updateMany({
      where: { id: row.id, status: 'pending' },
      data: { next_attempt_at: until, error: reason, attempts: { decrement: 1 } },
    });
    return { status: 'closed' };
  }

  /** La persona pidió el cierre completo también en su horario sin mensajes. */
  private async closeIsAlways({ store_id, user_id }: ClaimedRow): Promise<boolean> {
    const preference = await this.prisma.platform_whatsapp_preferences.findUnique({
      where: { store_id_user_id_notice: { store_id, user_id, notice: CASH_CLOSE_PREFERENCE } },
      select: { always: true },
    });
    return preference?.always === true;
  }

  /**
   * El cierre de QUI-1379 por este canal ya dice la diferencia: no van dos
   * mensajes. `null` = no le toca, falló o se omitió.
   */
  private async closeStatus(
    row: ClaimedRow,
    data: Record<string, unknown>,
  ): Promise<'sent' | 'pending' | null> {
    const session_id = Number(data.session_id) || 0;
    if (!session_id) return null;
    const closes = await this.prisma.notice_recipient_deliveries.findMany({
      where: {
        store_id: row.store_id,
        flow_key: CASH_CLOSE_FLOW,
        source_id: session_id,
        channel: 'whatsapp',
        status: { in: ['pending', 'sent'] },
        recipient: { address: `user:${row.user_id}` },
      },
      select: { status: true },
    });
    if (closes.length === 0) return null;
    return closes.some(({ status }) => status === 'sent') ? 'sent' : 'pending';
  }

  private async send(ready: ReadyRow[]): Promise<VendixWhatsappSendOutcome> {
    const [first] = ready;
    const { store_id, user_id } = first.row;
    const single = ready.length === 1;
    const template: VendixWhatsappTemplateKey = single ? first.notice.template : 'digest';
    if (!(await this.templates.isSendable(template))) {
      return { status: 'failed', retryable: false, error: 'Plantilla sin aprobar en Meta' };
    }
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { name: true },
    });
    const first_id = Math.min(...ready.map(({ row }) => row.id));
    return this.sender.sendNotice({
      reference: single ? `notice:${first.row.id}` : `digest:${first_id}`,
      kind: single ? `notice:${first.notice.key}` : 'notice:digest',
      store_id,
      user_id,
      link_id: first.link_id,
      to: first.to,
      template,
      variables: [
        store?.name ?? 'tu tienda',
        single ? first.detail : digestText(ready.map(({ notice }) => notice.key)),
      ],
      path: single ? first.path : '/admin/dashboard',
    });
  }

  private async finish(ready: ReadyRow[], outcome: VendixWhatsappSendOutcome, now: Date): Promise<void> {
    const rows = ready.map(({ row }) => row);
    switch (outcome.status) {
      case 'sent':
      case 'duplicate':
        return this.close(rows, { status: 'sent', sent_at: now, error: null });
      case 'unknown':
        return this.close(rows, { status: 'failed', error: 'Meta no confirmó la entrega' });
      case 'off':
        return this.close(rows, { status: 'skipped', error: 'Canal apagado' });
      case 'limit':
        await this.close(rows, { status: 'skipped', error: 'Tope mensual de la tienda' });
        return this.announceLimit(rows[0].store_id);
      case 'failed':
        return outcome.retryable
          ? this.retry(rows, outcome.error, now)
          : this.close(rows, { status: 'failed', error: outcome.error.slice(0, 1000) });
    }
  }

  /** Un solo aviso por tienda y mes. El cierre por WhatsApp no tiene otra salida: se dice. */
  async announceLimit(store_id: number): Promise<void> {
    try {
      if (!(await this.usage.claimLimitNotice(store_id))) return;
      const { monthly_limit } = await this.usage.view(store_id);
      await this.notifications.createForStoreAdmins(
        store_id,
        'vendix_whatsapp_limit_reached',
        'Tope de avisos por WhatsApp',
        `La tienda usó los ${monthly_limit} mensajes de WhatsApp de este mes. Los demás avisos siguen por correo y en la campana. Los cierres de caja por el WhatsApp de Vendix no saldrán hasta el próximo mes: si los necesitas, agrega un correo en «Enviar cada cierre».`,
      );
    } catch (error) {
      this.logger.error(`Limit notice of store ${store_id} failed: ${(error as Error)?.message}`);
    }
  }

  private async skip(row: ClaimedRow, reason: string): Promise<Prepared> {
    await this.close([row], { status: 'skipped', error: reason });
    return { status: 'closed' };
  }

  private async close(
    rows: ClaimedRow[],
    data: Prisma.notification_deliveriesUpdateManyMutationInput,
  ): Promise<void> {
    await this.prisma.notification_deliveries.updateMany({
      where: { id: { in: rows.map((row) => row.id) }, status: 'pending' },
      data,
    });
  }

  private async retry(rows: ClaimedRow[], error: string, now: Date): Promise<void> {
    const attempts = Math.max(...rows.map((row) => row.attempts));
    this.logger.warn(`Delivery ${rows.map((row) => row.id).join(',')} attempt ${attempts}: ${error}`);
    if (attempts >= DELIVERY_MAX_ATTEMPTS) {
      return this.close(rows, { status: 'failed', error: error.slice(0, 1000) });
    }
    const delay = DELIVERY_BACKOFF_MINUTES[Math.min(attempts, DELIVERY_BACKOFF_MINUTES.length) - 1];
    // Las que esperaron conservan su marca para volver a salir juntas.
    const held = rows.some((row) => row.error === HELD_BY_QUIET_HOURS);
    return this.close(rows, {
      next_attempt_at: new Date(now.getTime() + delay * 60_000),
      error: held ? HELD_BY_QUIET_HOURS : error.slice(0, 1000),
    });
  }
}

function parsePayload(value: Prisma.JsonValue): {
  flow_key: string | null;
  data: Record<string, unknown>;
} {
  const raw =
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const data = raw.data;
  return {
    flow_key: typeof raw.flow_key === 'string' ? raw.flow_key : null,
    data: data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {},
  };
}
