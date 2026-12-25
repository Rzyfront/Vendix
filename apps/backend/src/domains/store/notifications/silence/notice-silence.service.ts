import { Injectable, Logger } from '@nestjs/common';
import { notification_type_enum, platform_whatsapp_links, Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { resolveTimezoneCascade } from '../../../../common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  ALWAYS_DELIVERED_NOTICE_TYPES,
  FACTORY_QUIET,
  HELD_BY_SILENCE,
  NOTICE_SILENCE_CONFIG_KEY,
  NoticeSilence,
  NoticeSubject,
  PauseLength,
  QuietSchedule,
  ReadyEmail,
  SilenceChannel,
  pauseEnd,
  quietFromWhatsapp,
  readNoticeSilence,
  silentUntil,
} from './notice-silence.util';

type WhatsappQuiet = Pick<
  platform_whatsapp_links,
  'user_id' | 'quiet_enabled' | 'quiet_start' | 'quiet_end'
>;

export interface NoticeSilenceView {
  quiet: QuietSchedule;
  /** `null` si no hay pausa o ya terminó. */
  paused_until: string | null;
  /** Zona de la tienda de la sesión. */
  timezone: string;
  whatsapp_connected: boolean;
}

/** Cuánto se reutiliza una lectura para los paneles abiertos (ms). */
export const SILENCE_MEMO_MS = 5_000;

/**
 * QUI-1395 · Horario sin molestar y pausa de cada persona. Lo consultan los
 * tres canales antes de enviar. Solo decide sobre avisos del panel al personal:
 * nada de clientes ni de los destinatarios que elige el negocio.
 */
@Injectable()
export class NoticeSilenceService {
  private readonly logger = new Logger(NoticeSilenceService.name);
  private readonly memo = new Map<string, { at: number; until: Promise<Date | null> }>();

  constructor(private readonly prisma: GlobalPrismaService) {}

  // ── Lo que decide cada envío ──────────────────────────────────────────────

  /**
   * Personas en silencio y hasta cuándo. Si no se puede leer, nadie lo está:
   * un aviso de más es mejor que uno perdido.
   */
  async silentPeople(
    store_id: number,
    user_ids: number[],
    type: string,
    channel: Exclude<SilenceChannel, 'whatsapp'>,
    now = new Date(),
  ): Promise<Map<number, Date>> {
    const silent = new Map<number, Date>();
    if (user_ids.length === 0 || ALWAYS_DELIVERED_NOTICE_TYPES.has(type)) return silent;
    try {
      const saved = await this.read(user_ids);
      if (saved.size === 0) return silent;
      const timezone = await this.timezone(store_id);
      for (const [user_id, silence] of saved) {
        const until = silentUntil(silence, channel, timezone, now);
        if (until) silent.set(user_id, until);
      }
    } catch (error) {
      this.logger.warn(`Store ${store_id} silence unreadable: ${(error as Error)?.message}`);
    }
    return silent;
  }

  /**
   * Para los emisores que envían su propio correo sin pasar por la cola: si la
   * persona está en silencio, lo deja en `notification_deliveries` hasta el
   * final y devuelve `true` (no enviarlo ahora). `dedupe_key` identifica el
   * aviso: un reintento no lo encola dos veces. Si no se puede guardar, sale ya.
   * Con `subject`, al terminar solo sale si eso sigue pendiente.
   */
  async holdEmail(
    notice: {
      store_id: number;
      user_id: number;
      type: notification_type_enum;
      dedupe_key: string;
      subject?: NoticeSubject;
    },
    email: ReadyEmail,
    now = new Date(),
  ): Promise<boolean> {
    const { store_id, user_id, type, dedupe_key, subject } = notice;
    const until = (await this.silentPeople(store_id, [user_id], type, 'email', now)).get(user_id);
    if (!until) return false;
    try {
      await this.prisma.notification_deliveries.createMany({
        data: [
          {
            store_id,
            user_id,
            type,
            channel: 'email',
            dedupe_key,
            next_attempt_at: until,
            error: HELD_BY_SILENCE,
            payload: {
              title: email.subject,
              body: '',
              url: null,
              flow_key: null,
              email: { ...email },
              ...(subject && { subject: { ...subject } }),
            },
          },
        ],
        skipDuplicates: true,
      });
      return true;
    } catch (error) {
      this.logger.warn(`E-mail ${dedupe_key} of user ${user_id} not held: ${(error as Error)?.message}`);
      return false;
    }
  }

  /** WhatsApp de Vendix: sin horario propio, vale el que la persona guardó en ese canal. */
  async whatsappSilentUntil(store_id: number, link: WhatsappQuiet, now = new Date()): Promise<Date | null> {
    const saved = link.user_id === null ? undefined : (await this.read([link.user_id])).get(link.user_id);
    const silence: NoticeSilence = {
      quiet: saved?.quiet ?? quietFromWhatsapp(link),
      paused_until: saved?.paused_until ?? null,
    };
    if (!silence.quiet && !silence.paused_until) return null;
    return silentUntil(silence, 'whatsapp', await this.timezone(store_id), now);
  }

  /** Un aviso en vivo llega a la campana de quien está en silencio, pero sin sonar. */
  async hush<T extends object>(store_id: number, user_id: number, payload: T): Promise<T> {
    const type = (payload as { type?: unknown }).type;
    if (typeof type === 'string' && ALWAYS_DELIVERED_NOTICE_TYPES.has(type)) return payload;
    return (await this.deviceSilentUntil(store_id, user_id)) ? { ...payload, sound: { id: null } } : payload;
  }

  /** Una lectura por persona sirve a sus pestañas y a una ráfaga de avisos. */
  private async deviceSilentUntil(store_id: number, user_id: number): Promise<Date | null> {
    const key = `${store_id}|${user_id}`;
    const now = Date.now();
    let hit = this.memo.get(key);
    if (!hit || now - hit.at >= SILENCE_MEMO_MS) {
      for (const [old, read] of this.memo) if (now - read.at >= SILENCE_MEMO_MS) this.memo.delete(old);
      const until = this.silentPeople(store_id, [user_id], '', 'device').then(
        (silent) => silent.get(user_id) ?? null,
      );
      hit = { at: now, until };
      this.memo.set(key, hit);
    }
    const until = await hit.until;
    return until && until.getTime() > now ? until : null;
  }

  // ── Lo que ajusta la persona ──────────────────────────────────────────────

  async view(user_id: number, store_id: number | null, now = new Date()): Promise<NoticeSilenceView> {
    const [saved, link, timezone] = await Promise.all([
      this.read([user_id]),
      this.prisma.platform_whatsapp_links.findFirst({
        where: { user_id, status: 'active' },
        select: { quiet_enabled: true, quiet_start: true, quiet_end: true },
      }),
      this.timezone(store_id),
    ]);
    const silence = saved.get(user_id);
    const paused = silence?.paused_until ?? null;
    return {
      quiet: silence?.quiet ?? (link && quietFromWhatsapp(link)) ?? { ...FACTORY_QUIET },
      paused_until: paused && new Date(paused) > now ? paused : null,
      timezone,
      whatsapp_connected: link !== null,
    };
  }

  async saveQuiet(user_id: number, quiet: QuietSchedule): Promise<void> {
    if (quiet.start === quiet.end) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_QUIET_INVALID);
    }
    await this.write(user_id, (silence) => ({ ...silence, quiet }));
  }

  async pause(user_id: number, store_id: number | null, length: PauseLength | null): Promise<void> {
    const until = length && pauseEnd(length, await this.timezone(store_id), new Date());
    await this.write(user_id, (silence) => ({ ...silence, paused_until: until?.toISOString() ?? null }));
  }

  /** De fábrica: sin horario ni pausa, tampoco en WhatsApp. */
  async reset(user_id: number): Promise<void> {
    await this.write(user_id, () => null);
  }

  /**
   * Un panel abierto desde antes de este ajuste todavía guarda el horario en
   * WhatsApp: si la persona ya tiene el suyo aquí, lo sigue.
   */
  async followWhatsappHours(
    user_id: number,
    hours: Pick<QuietSchedule, 'enabled' | 'start' | 'end'>,
  ): Promise<void> {
    const quiet = (await this.read([user_id])).get(user_id)?.quiet;
    if (!quiet) return;
    const { enabled, start, end } = hours;
    await this.saveQuiet(user_id, { ...quiet, enabled, start, end });
  }

  // ── Interno ───────────────────────────────────────────────────────────────

  /** Solo esta llave: `config` lleva además el menú completo de la persona. */
  private async read(user_ids: number[]): Promise<Map<number, NoticeSilence>> {
    const rows = await this.prisma.$queryRaw<Array<{ user_id: number; silence: unknown }>>(Prisma.sql`
      SELECT user_id, config -> ${NOTICE_SILENCE_CONFIG_KEY}::text AS silence
      FROM user_settings
      WHERE user_id = ANY(${user_ids}::int[])
        AND config -> ${NOTICE_SILENCE_CONFIG_KEY}::text IS NOT NULL`);
    return new Map(rows.map((row) => [row.user_id, readNoticeSilence(row.silence)]));
  }

  private async timezone(store_id: number | null): Promise<string> {
    if (store_id === null) return resolveTimezoneCascade();
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { timezone: true, store_settings: { select: { settings: true } } },
    });
    const settings = store?.store_settings?.settings as { general?: { timezone?: string } } | null | undefined;
    return resolveTimezoneCascade(store?.timezone, settings?.general?.timezone);
  }

  /**
   * Cambia solo esta llave y deja igual el horario del celular conectado, que
   * es el que lee un proceso de la versión anterior durante un despliegue. La
   * fila se bloquea para que dos guardados seguidos no se pisen.
   */
  private async write(
    user_id: number,
    change: (silence: NoticeSilence) => NoticeSilence | null,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT 1 FROM user_settings WHERE user_id = ${user_id} FOR UPDATE`;
      const row = await tx.user_settings.findUnique({ where: { user_id }, select: { config: true } });
      const { [NOTICE_SILENCE_CONFIG_KEY]: previous, ...rest } = (row?.config ?? {}) as Record<string, unknown>;
      const next = change(readNoticeSilence(previous));
      const config = (next
        ? { ...rest, [NOTICE_SILENCE_CONFIG_KEY]: next }
        : rest) as unknown as Prisma.InputJsonValue;
      if (row || next) {
        await tx.user_settings.upsert({
          where: { user_id },
          update: { config, updated_at: new Date() },
          create: { user_id, config },
        });
      }
      // Una pausa no toca el horario: sin uno guardado aquí, el de WhatsApp sigue.
      const quiet = next ? next.quiet : FACTORY_QUIET;
      if (quiet) {
        await tx.platform_whatsapp_links.updateMany({
          where: { user_id, status: 'active' },
          data: { quiet_enabled: quiet.enabled, quiet_start: quiet.start, quiet_end: quiet.end },
        });
      }
    });
    for (const key of this.memo.keys()) if (key.endsWith(`|${user_id}`)) this.memo.delete(key);
    await this.release(user_id);
  }

  /**
   * Lo que esperaba se vuelve a revisar con el ajuste nuevo. Solo filas sin
   * intentos: una que un worker está enviando ya sumó el suyo.
   */
  private async release(user_id: number): Promise<void> {
    const now = new Date();
    const waiting = { status: 'pending' as const, attempts: 0, next_attempt_at: { gt: now } };
    try {
      await Promise.all([
        this.prisma.notification_deliveries.updateMany({
          where: { ...waiting, user_id, error: HELD_BY_SILENCE },
          data: { next_attempt_at: now },
        }),
        this.prisma.notice_recipient_deliveries.updateMany({
          where: { ...waiting, channel: 'whatsapp', recipient: { user_id } },
          data: { next_attempt_at: now },
        }),
      ]);
    } catch (error) {
      // Saldrán a la hora que ya tenían.
      this.logger.warn(`Held notices of user ${user_id} not released: ${(error as Error)?.message}`);
    }
  }
}
