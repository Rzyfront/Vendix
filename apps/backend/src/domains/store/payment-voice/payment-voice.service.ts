import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { isCounterSale } from '../orders/shared/sale-lane.util';
import { COLOMBIAN_BANKS } from '../../../common/banks/colombian-banks';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import type { SseNotificationPayload } from '../notifications/interfaces/notification-events.interface';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import { NoticeSilenceService } from '../notifications/silence/notice-silence.service';
import type {
  PaymentAttemptBlockedEvent,
  PaymentConfirmedEvent,
} from '../payment-validation/contracts/payment-events.contract';
import { paymentSourceSql } from '../payment-validation/services/payment-source.sql';
import { parseValidatableRef } from '../payment-validation/payment-validation.types';
import { isAddiLink } from '../payments/utils/addi-attempt.util';
import {
  PAYMENT_VOICE_EVENT,
  type PaymentVoiceClaim,
  type PaymentVoiceClaimResult,
  type PaymentVoiceSignal,
} from './payment-voice.contract';
import { confirmedPhrase, resolvePaymentVoice, REVIEW_PHRASE } from './payment-voice-phrase.util';

/** Cuánto se guarda un anuncio para poder reclamarlo. */
const EVENT_TTL_SECONDS = 300;
/** Los motivos de una misma respuesta llegan casi juntos. */
const SAME_ANSWER_SECONDS = 5;
/** Un pago más viejo ya no se anuncia. */
export const MAX_EVENT_AGE_MS = 2 * 60_000;

/**
 * Algunos cobros avisan antes de terminar de guardarse: se vuelve a leer hasta
 * verlo recibido. Si nunca queda, no se anuncia.
 */
export const RECHECK_DELAYS_MS = [300, 700, 1_500, 3_000] as const;
const RECEIVED_STATES = ['succeeded', 'captured'];
/** El dinero que llega a una cuenta. El efectivo y el datáfono los ve quien cobra. */
const ANNOUNCED_METHODS = ['bank_transfer', 'wompi', 'addi'];
/** El nombre guardado de una pasarela enumera bancos que no intervinieron en el pago. */
const GATEWAY_NAMES: Record<string, string> = { wompi: 'Wompi', addi: 'Addi' };

const SILENT: PaymentVoiceClaimResult = { play: false, text: null, tone: null };

/** El anuncio guardado: el texto ya respeta lo que la tienda eligió decir. */
interface StoredAnnouncement {
  text: string;
  tone: 'confirmed' | 'review';
  occurred_at: string;
  cash_session_id: number | null;
  /** Venta de la caja o de una mesa; un pedido en línea no suena en una caja cualquiera. */
  in_store: boolean;
}

interface PaymentPlace {
  order_id: number | null;
  cash_session_id: number | null;
  created_by_user_id: number | null;
  in_store: boolean;
  bank: string | null;
  table: string | null;
  customer: string | null;
  /** El pago como quedó guardado; `null` si no se encontró. */
  saved: SavedPayment | null;
}

interface SavedPayment {
  received: boolean;
  /** `false`: efectivo, datáfono, dinero que ya se tenía, o el cobro de una solicitud que ya se anunció. */
  announced: boolean;
  /** Dinero que la tienda ya tenía: un anticipo aplicado o retenido. No entró nada ahora. */
  already_held: boolean;
  /** Transferencia recibida que nadie ha comparado con el banco. */
  unverified: boolean;
  amount: number;
  currency: string;
  paid_at: Date | null;
}

/** Lo que cada forma de cobrar deja escrito en el pago. */
interface ChargeDetails {
  payment_type?: string;
  /** Cuenta dividida. */
  financial_request?: object;
  metadata?: { is_pos_payment?: boolean; awaiting_bank?: boolean };
  service_rental?: { payment_request_id?: number; in_person?: boolean };
  /** Anticipo aplicado a una cuenta, o retenido porque el cliente no llegó. */
  service_deposit?: object;
  /** Lo retenido al cancelar un pedido programado. */
  scheduled_order_retention?: object;
}

/** Lo recaudado al entregar: en una ruta o con una remisión. */
const DELIVERY_COLLECTIONS = ['dispatch_route', 'dispatch_note'];

/** Cobro que anotó el equipo: caja, «Registrar pago», cuenta dividida, reserva en persona o entrega. */
const registeredByStaff = (details: ChargeDetails): boolean =>
  details.payment_type === 'direct' ||
  details.metadata?.is_pos_payment === true ||
  details.financial_request !== undefined ||
  details.service_rental?.in_person === true ||
  DELIVERY_COLLECTIONS.includes(details.payment_type ?? '');

const NO_PLACE: PaymentPlace = {
  order_id: null,
  cash_session_id: null,
  created_by_user_id: null,
  in_store: false,
  bank: null,
  table: null,
  customer: null,
  saved: null,
};

/**
 * QUI-1465 — la caja anuncia en voz alta cuando entra un pago.
 *
 * El aviso en vivo llega a toda la tienda sin valor ni nombre; cada equipo
 * reclama el anuncio y solo el que lo gana recibe el texto. Lo lee la voz del
 * equipo: aquí no se genera audio ni se gasta IA.
 */
@Injectable()
export class PaymentVoiceService {
  private readonly logger = new Logger(PaymentVoiceService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly sse: NotificationsSseService,
    private readonly silence: NoticeSilenceService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  // ── Publicar ──────────────────────────────────────────────────────────────

  /** Requiere el contexto de la tienda del evento (ver `PaymentVoiceListener`). */
  async publishConfirmed(event: PaymentConfirmedEvent): Promise<void> {
    const voice = await this.settings(event.store_id);
    if (!voice.enabled || !voice.announce_confirmed) return;
    const place = await this.place(event.store_id, event.payment_ref, event.notice_id);
    if (place.saved?.already_held) return;
    if (!(await this.firstNotice(event.store_id, event.payment_ref, place))) return;
    await this.publish(event, place, {
      tone: 'confirmed',
      text: confirmedPhrase({ ...place, amount: event.amount, currency: event.currency }, voice.detail),
    });
  }

  /** Un cobro que no pasó por Pagos. Lo que se dice sale del pago guardado, no del aviso. */
  async publishReceived(storeId: number, ref: string): Promise<void> {
    const voice = await this.settings(storeId);
    if (!voice.enabled || (!voice.announce_confirmed && !voice.announce_unverified)) return;
    let place = await this.place(storeId, ref, null);
    for (const delay of RECHECK_DELAYS_MS) {
      if (place.saved && (place.saved.received || !place.saved.announced)) break;
      await this.pause(delay);
      place = await this.place(storeId, ref, null);
    }
    const { saved } = place;
    if (!saved?.received || !saved.announced || !(saved.amount > 0)) return;
    if (!(saved.unverified ? voice.announce_unverified : voice.announce_confirmed)) return;
    if (!(await this.firstNotice(storeId, ref, place, saved.unverified))) return;
    await this.publish(
      {
        event_id: `${saved.unverified ? 'registered' : 'confirmed'}:${ref}:received`,
        store_id: storeId,
        payment_ref: ref,
        // Un aviso reenviado mucho después no suena: cuenta desde que entró el pago.
        occurred_at: (saved.paid_at ?? new Date()).toISOString(),
      },
      place,
      { tone: 'confirmed', text: confirmedPhrase({ ...place, ...saved }, voice.detail, saved.unverified) },
    );
  }

  protected pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Validar en Pagos también avisa como cobro recibido: el primero de los dos lo
   * anuncia. Con la fecha del pago: revertido y vuelto a validar, suena otra vez.
   * «Por verificar» va aparte: después de él sí suena «Pago confirmado».
   */
  private async firstNotice(storeId: number, ref: string, place: PaymentPlace, unverified = false): Promise<boolean> {
    const key = `payvoice:${unverified ? 'registered' : 'published'}:${storeId}:${ref}:${place.saved?.paid_at?.getTime() ?? 0}`;
    return (await this.redis.set(key, '1', 'EX', EVENT_TTL_SECONDS, 'NX')) === 'OK';
  }

  async publishBlocked(event: PaymentAttemptBlockedEvent): Promise<void> {
    const voice = await this.settings(event.store_id);
    const wanted = event.reason === 'already_used' ? voice.announce_repeated : voice.announce_review;
    if (!voice.enabled || !wanted) return;
    if (event.check_id && !(await this.firstBlock(event))) return;
    const place = event.payment_ref ? await this.place(event.store_id, event.payment_ref, null) : NO_PLACE;
    await this.publish(event, place, { tone: 'review', text: REVIEW_PHRASE });
  }

  /** Un motivo suena una vez por consulta; otro motivo, después, también. Dos en la misma respuesta son un solo aviso. */
  private async firstBlock({ store_id, check_id, reason }: PaymentAttemptBlockedEvent): Promise<boolean> {
    const key = `payvoice:blocked:${store_id}:${check_id}`;
    if ((await this.redis.set(`${key}:${reason}`, '1', 'EX', EVENT_TTL_SECONDS, 'NX')) !== 'OK') return false;
    return (await this.redis.set(key, '1', 'EX', SAME_ANSWER_SECONDS, 'NX')) === 'OK';
  }

  private async publish(
    event: { event_id: string; store_id: number; payment_ref: string | null; occurred_at: string },
    place: PaymentPlace,
    announcement: Pick<StoredAnnouncement, 'text' | 'tone'>,
  ): Promise<void> {
    const stored: StoredAnnouncement = {
      ...announcement,
      occurred_at: event.occurred_at,
      cash_session_id: place.cash_session_id,
      in_store: place.in_store,
    };
    await this.redis.set(
      this.eventKey(event.store_id, event.event_id),
      JSON.stringify(stored),
      'EX',
      EVENT_TTL_SECONDS,
    );
    const signal: PaymentVoiceSignal = {
      type: PAYMENT_VOICE_EVENT,
      event_id: event.event_id,
      payment_ref: event.payment_ref,
      order_id: place.order_id,
      cash_session_id: place.cash_session_id,
      created_by_user_id: place.created_by_user_id,
    };
    this.sse.push(event.store_id, signal as unknown as SseNotificationPayload);
  }

  // ── Reclamar ──────────────────────────────────────────────────────────────

  async claim(input: PaymentVoiceClaim, now = Date.now()): Promise<PaymentVoiceClaimResult> {
    const storeId = RequestContextService.getStoreId();
    const userId = RequestContextService.getUserId();
    if (!storeId || !userId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    let raw: string | null;
    try {
      raw = await this.redis.get(this.eventKey(storeId, input.event_id));
    } catch (error) {
      return this.unavailable(error);
    }
    if (!raw) throw new VendixHttpException(ErrorCodes.PAYVOICE_EVENT_NOT_FOUND);
    const stored = JSON.parse(raw) as StoredAnnouncement;

    if (now - Date.parse(stored.occurred_at) > MAX_EVENT_AGE_MS) return SILENT;
    if (input.as === 'open_register' && !(await this.isTheRegister(storeId, userId, stored))) return SILENT;
    // Antes de reclamar: quien está en silencio no le quita el anuncio a otro.
    if ((await this.silence.silentPeople(storeId, [userId], '', 'device')).has(userId)) return SILENT;

    try {
      if (!(await this.win(storeId, input, stored))) return SILENT;
    } catch (error) {
      return this.unavailable(error);
    }
    return { play: true, text: stored.text, tone: stored.tone };
  }

  /**
   * Uno por pago entre el equipo que cobró y las cajas; uno por equipo para los
   * que anuncian todo. El equipo se marca siempre: con dos pestañas, una de cada
   * clase, suena una sola vez.
   */
  private async win(storeId: number, input: PaymentVoiceClaim, stored: StoredAnnouncement): Promise<boolean> {
    // Con la fecha: un pago revertido y vuelto a validar se anuncia de nuevo.
    const base = `payvoice:claim:${storeId}:${input.event_id}:${stored.occurred_at}`;
    const take = async (key: string) =>
      (await this.redis.set(key, '1', 'EX', EVENT_TTL_SECONDS, 'NX')) === 'OK';
    if (input.as !== 'announce_all' && !(await take(base))) return false;
    return take(`${base}:${input.device_id}`);
  }

  /** La caja que cobró, o cualquier caja abierta de la tienda si esa ya se cerró. */
  private async isTheRegister(storeId: number, userId: number, stored: StoredAnnouncement): Promise<boolean> {
    if (!stored.in_store && stored.cash_session_id === null) return false;
    const sessions = await this.prisma.cash_register_sessions.findMany({
      where: {
        store_id: storeId,
        status: 'open',
        OR: [{ opened_by: userId }, ...(stored.cash_session_id ? [{ id: stored.cash_session_id }] : [])],
      },
      select: { id: true, opened_by: true },
    });
    const origin = sessions.find((session) => session.id === stored.cash_session_id);
    return origin ? origin.opened_by === userId : sessions.length > 0;
  }

  /** Sin Redis no se sabe si otro equipo ya lo dijo: mejor callar que repetir. */
  private unavailable(error: unknown): PaymentVoiceClaimResult {
    this.logger.warn(`Payment voice claim unavailable: ${(error as Error)?.message}`);
    return SILENT;
  }

  private eventKey(storeId: number, eventId: string): string {
    return `payvoice:event:${storeId}:${eventId}`;
  }

  // ── Datos ─────────────────────────────────────────────────────────────────

  private async settings(storeId: number) {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id: storeId },
      select: { settings: true },
    });
    return resolvePaymentVoice((row?.settings as { payment_voice?: unknown } | null)?.payment_voice);
  }

  /** Dónde se cobró y qué se puede decir de ese pago. */
  private async place(storeId: number, ref: string, noticeId: number | null): Promise<PaymentPlace> {
    const { source_type, source_id } = parseValidatableRef(ref);
    // El aviso del banco queda unido al pago antes de confirmarlo.
    const use = noticeId
      ? { notice_id: noticeId }
      : await this.prisma.bank_payment_notice_uses.findFirst({
          where: { store_id: storeId, source_type, source_id },
          select: { notice_id: true },
        });
    const notice = use
      ? await this.prisma.bank_payment_notices.findFirst({
          where: { id: use.notice_id, store_id: storeId },
          select: { bank: true },
        })
      : null;
    const noticeBank = COLOMBIAN_BANKS.find((bank) => bank.code === notice?.bank)?.name ?? null;

    const verified = !!use || (await this.isVerified(storeId, source_type, source_id));

    if (source_type !== 'order_payment' && source_type !== 'payment_request') {
      return this.placeOutsideOrders(storeId, source_type, source_id, noticeBank, verified);
    }
    if (source_type === 'payment_request') {
      const request = await this.prisma.payment_requests.findFirst({
        where: { id: source_id, store_id: storeId },
        select: {
          created_by_user_id: true,
          status: true,
          amount: true,
          currency: true,
          paid_at: true,
          payment_link: { select: { status: true, wompi_link_id: true } },
        },
      });
      if (!request) return NO_PLACE;
      const link = request.payment_link;
      const gateway = link?.status === 'paid' ? GATEWAY_NAMES[isAddiLink(link) ? 'addi' : 'wompi'] : null;
      return {
        ...NO_PLACE,
        created_by_user_id: request.created_by_user_id,
        bank: gateway ?? noticeBank,
        saved: {
          received: request.status === 'paid',
          announced: true,
          already_held: false,
          unverified: !gateway && !verified,
          amount: Number(request.amount),
          currency: request.currency,
          paid_at: request.paid_at,
        },
      };
    }

    const payment = await this.prisma.payments.findFirst({
      where: { id: source_id, orders: { store_id: storeId } },
      select: {
        state: true,
        amount: true,
        currency: true,
        paid_at: true,
        collected_by_user_id: true,
        gateway_response: true,
        bank_account: { select: { bank_name: true } },
        store_payment_method: {
          select: { display_name: true, system_payment_method: { select: { display_name: true, type: true } } },
        },
        orders: {
          select: {
            id: true,
            channel: true,
            origin_cash_session_id: true,
            created_by_user_id: true,
            customer_alias: true,
            users: { select: { first_name: true, last_name: true } },
            table_sessions: {
              orderBy: { id: 'desc' },
              take: 1,
              select: { table: { select: { name: true } } },
            },
          },
        },
      },
    });
    if (!payment) return NO_PLACE;
    const { orders: order, store_payment_method: method } = payment;
    const details = (payment.gateway_response ?? {}) as ChargeDetails;
    const type = method?.system_payment_method?.type ?? '';
    const alreadyHeld = !!details.service_deposit || !!details.scheduled_order_retention;
    const atTable = order.table_sessions.length > 0;
    return {
      order_id: order.id,
      cash_session_id: await this.registerOf(
        storeId,
        payment.collected_by_user_id,
        order.origin_cash_session_id,
        details,
        atTable,
      ),
      created_by_user_id: order.created_by_user_id,
      // La mesa que abre el comensal con el QR nace como orden en línea, pero está en el local.
      in_store: isCounterSale(order) || atTable,
      bank:
        GATEWAY_NAMES[type] ??
        noticeBank ??
        payment.bank_account?.bank_name ??
        method?.display_name ??
        method?.system_payment_method?.display_name ??
        null,
      table: order.table_sessions[0]?.table?.name ?? null,
      customer:
        order.customer_alias ?? [order.users?.first_name, order.users?.last_name].filter(Boolean).join(' '),
      saved: {
        // La que espera al banco se registró y suena «por verificar» (QUI-1488).
        received: RECEIVED_STATES.includes(payment.state) || (payment.state === 'pending' && !!details.metadata?.awaiting_bank),
        // El cobro que nace de una solicitud pagada ya se anunció con ella.
        announced:
          ANNOUNCED_METHODS.includes(type) && !alreadyHeld && !details.service_rental?.payment_request_id,
        already_held: alreadyHeld,
        unverified: type === 'bank_transfer' && !verified,
        amount: Number(payment.amount),
        currency: payment.currency ?? 'COP',
        paid_at: payment.paid_at,
      },
    };
  }

  private async isVerified(storeId: number, source_type: string, source_id: number): Promise<boolean> {
    const record = await this.prisma.payment_validation_records.findFirst({
      where: { store_id: storeId, source_type, source_id },
      select: { status: true },
    });
    return record?.status === 'validated';
  }

  /** Separados, cartera, reservas y rutas: solo suenan sus transferencias. */
  private async placeOutsideOrders(
    storeId: number,
    source_type: string,
    source_id: number,
    noticeBank: string | null,
    verified: boolean,
  ): Promise<PaymentPlace> {
    const [row] = await this.prisma.withoutScope().$queryRaw<
      Array<{ amount: unknown; currency: string | null; paid_at: Date | null; bank: string | null; customer_name: string | null }>
    >(Prisma.sql`${paymentSourceSql(storeId)}
      SELECT u.amount, u.currency, u.effective_at AS paid_at, u.bank_account_name AS bank, u.customer_name
        FROM u WHERE u.source_type = ${source_type} AND u.source_id = ${source_id} AND u.collected`);
    if (!row) return NO_PLACE;
    return {
      ...NO_PLACE,
      in_store: true,
      bank: noticeBank ?? row.bank,
      customer: row.customer_name,
      saved: {
        received: true,
        announced: true,
        already_held: false,
        unverified: !verified,
        amount: Number(row.amount),
        currency: row.currency ?? 'COP',
        paid_at: row.paid_at,
      },
    };
  }

  /**
   * Un cobro hecho en la tienda suena en la caja de quien cobró, aunque la orden
   * naciera en otra; también el que pidió un comensal y no nació en ninguna caja.
   * Uno validado después, en la caja donde nació la orden.
   */
  private async registerOf(
    storeId: number,
    collectorId: number | null,
    originId: number | null,
    details: ChargeDetails,
    atTable: boolean,
  ): Promise<number | null> {
    const chargedInStore = registeredByStaff(details) || (atTable && originId === null);
    if (!collectorId || !chargedInStore) return originId;
    const session = await this.prisma.cash_register_sessions.findFirst({
      where: { store_id: storeId, status: 'open', opened_by: collectorId },
      select: { id: true },
    });
    return session?.id ?? originId;
  }
}
