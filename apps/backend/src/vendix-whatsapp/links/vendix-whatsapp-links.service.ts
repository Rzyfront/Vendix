import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, platform_whatsapp_links } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../../common/redis/redis.module';
import { ErrorCodes, VendixHttpException } from '../../common/errors';
import { EmailService } from '../../email/email.service';
import { buildNotificationEmail } from '../../email/templates/notification-email.template';
import { NotificationRecipientsService } from '../../domains/store/notifications/notification-recipients.service';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import {
  CONSENT_TEXT,
  CONSENT_VERSION,
  LINK_CODES_PER_HOUR,
  LINK_CODE_TTL_MINUTES,
  LINK_STALE_DAYS,
  PASSWORD_ATTEMPTS,
  PASSWORD_WINDOW_SECONDS,
} from '../vendix-whatsapp.constants';
import { VendixWhatsappAccessService } from '../assistant/vendix-whatsapp-access.service';
import { VendixWhatsappConfigService } from '../config/vendix-whatsapp-config.service';
import { VendixWhatsappSenderService } from '../sender/vendix-whatsapp-sender.service';
import { VendixWhatsappStoresService } from '../stores/vendix-whatsapp-stores.service';
import { hashLinkCode, linkMessage, newLinkCode } from './link-code.util';

export type LinkClosedReason =
  | 'self'
  | 'admin'
  | 'chat'
  | 'replaced'
  | 'not_me'
  | 'stale';

/** Quien escribe, según Meta. `phone` falta si la persona oculta su número. */
export interface WhatsappSender {
  phone: string | null;
  meta_user_id: string | null;
}

export interface QuietHours {
  enabled: boolean;
  start: string;
  end: string;
}

interface ConfirmedLink {
  link: platform_whatsapp_links;
  /** Conexiones que esta reemplazó. */
  previous: platform_whatsapp_links[];
  store_id: number | null;
  store_name: string;
}

const CLOSED_EMAIL: Record<LinkClosedReason, string> = {
  self: 'Desconectaste tu WhatsApp de Vendix.',
  admin: 'Un administrador de tu tienda desconectó tu WhatsApp de Vendix.',
  chat: 'Tu WhatsApp se desconectó de Vendix desde el chat.',
  replaced: 'Tu WhatsApp se desconectó de Vendix porque se conectó otro celular o ese celular se conectó a otra cuenta.',
  not_me: 'Tu WhatsApp se desconectó de Vendix: quien usa ese celular dijo que no eres tú.',
  stale: 'Tu WhatsApp se desconectó de Vendix porque pasó mucho tiempo sin uso o el número cambió de dueño.',
};

/**
 * Celular ↔ usuario (S3 a S7). Nadie queda conectado sin las dos pruebas:
 * enviar el código desde el celular y confirmarlo en una sesión de Vendix.
 * `users.phone` nunca se lee aquí.
 */
@Injectable()
export class VendixWhatsappLinksService {
  private readonly logger = new Logger(VendixWhatsappLinksService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: VendixWhatsappConfigService,
    private readonly stores: VendixWhatsappStoresService,
    private readonly sender: VendixWhatsappSenderService,
    private readonly recipients: NotificationRecipientsService,
    private readonly email: EmailService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly access: VendixWhatsappAccessService,
  ) {}

  // ── Desde Vendix ──────────────────────────────────────────────────────────

  async view(user_id: number) {
    const [link, code] = await Promise.all([this.activeLink(user_id), this.openCode(user_id)]);
    return {
      link: link
        ? {
            phone_ending: ending(link.phone),
            connected_at: link.created_at,
            opted_out: link.opted_out_at !== null,
            quiet_hours: {
              enabled: link.quiet_enabled,
              start: link.quiet_start,
              end: link.quiet_end,
            },
          }
        : null,
      /** Celular que envió el código y espera el «Sí, es mío». */
      pending:
        code?.status === 'received'
          ? {
              id: code.id,
              phone_ending: ending(code.received_phone),
              expires_at: code.expires_at,
            }
          : null,
      /** Código generado que ningún celular ha enviado todavía. */
      waiting:
        code?.status === 'issued'
          ? { expires_in: Math.ceil((code.expires_at.getTime() - Date.now()) / 1000) }
          : null,
      consent: { version: CONSENT_VERSION, text: CONSENT_TEXT },
    };
  }

  /** Paso 1: contraseña y permiso; devuelve el código para enviar. */
  async start(
    store_id: number,
    user_id: number,
    input: { password: string; consent_version: string },
    now = new Date(),
  ) {
    // Sirve para los avisos o para hablar con Vex; sin ninguno, no hay para qué.
    if (!(await this.stores.isOn(store_id)) && !(await this.access.canAsk(user_id, store_id))) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_UNAVAILABLE);
    }
    await this.assertStaff(store_id, user_id);
    if (input.consent_version !== CONSENT_VERSION) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_CONSENT_REQUIRED);
    }
    await this.assertPassword(user_id, input.password);

    const issued = await this.prisma.platform_whatsapp_link_codes.count({
      where: { user_id, created_at: { gt: new Date(now.getTime() - 3_600_000) } },
    });
    if (issued >= LINK_CODES_PER_HOUR) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_TOO_MANY_ATTEMPTS);
    }

    await this.cancelPending(user_id);
    const code = newLinkCode();
    const expires_at = new Date(now.getTime() + LINK_CODE_TTL_MINUTES * 60_000);
    await this.prisma.platform_whatsapp_link_codes.create({
      data: {
        user_id,
        store_id,
        code_hash: hashLinkCode(code),
        consent_version: CONSENT_VERSION,
        expires_at,
      },
    });
    const { display_phone_number } = await this.config.runtime();
    const phone = (display_phone_number ?? '').replace(/\D/g, '');
    return {
      code,
      expires_at,
      whatsapp_number: display_phone_number,
      whatsapp_url: `https://wa.me/${phone}?text=${encodeURIComponent(linkMessage(code))}`,
    };
  }

  /** Paso 3: «Sí, es mío». Un solo uso, aunque se toque dos veces. */
  async confirm(user_id: number, code_id: number, now = new Date()) {
    const result: ConfirmedLink | null = await this.prisma
      .$transaction(async (tx: Prisma.TransactionClient) => {
        const claimed = await tx.platform_whatsapp_link_codes.updateMany({
          where: { id: code_id, user_id, status: 'received', expires_at: { gt: now } },
          data: { status: 'confirmed' },
        });
        if (claimed.count === 0) return null;
        const code = await tx.platform_whatsapp_link_codes.findUniqueOrThrow({
          where: { id: code_id },
          include: { store: { select: { name: true } } },
        });
        const phone = code.received_phone;
        if (!phone) return null;

        const previous = await tx.platform_whatsapp_links.findMany({
          where: {
            status: 'active',
            OR: [
              { user_id },
              { phone },
              ...(code.received_meta_user_id ? [{ meta_user_id: code.received_meta_user_id }] : []),
            ],
          },
        });
        await tx.platform_whatsapp_links.updateMany({
          where: { id: { in: previous.map((link) => link.id) }, status: 'active' },
          data: { status: 'closed', closed_reason: 'replaced', closed_at: now, closed_by: user_id },
        });
        await tx.platform_whatsapp_consents.createMany({
          data: previous.map((old) => ({
            user_id: old.user_id,
            link_id: old.id,
            action: 'revoked' as const,
            medium: 'vendix',
            phone: old.phone,
          })),
        });
        // El horario sin mensajes es de la persona, no del celular.
        const own = previous.find((link) => link.user_id === user_id);
        const link = await tx.platform_whatsapp_links.create({
          data: {
            user_id,
            phone,
            meta_user_id: code.received_meta_user_id,
            last_used_at: now,
            ...(own
              ? {
                  quiet_enabled: own.quiet_enabled,
                  quiet_start: own.quiet_start,
                  quiet_end: own.quiet_end,
                }
              : {}),
          },
        });
        await tx.platform_whatsapp_consents.create({
          data: {
            user_id,
            link_id: link.id,
            action: 'granted',
            medium: 'vendix',
            phone,
            text_version: CONSENT_VERSION,
            text: CONSENT_TEXT,
          },
        });
        return { link, previous, store_id: code.store_id, store_name: code.store?.name ?? 'Vendix' };
      })
      .catch((error: unknown) => {
        // Otra confirmación del mismo celular o usuario ganó la carrera.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return null;
        throw error;
      });
    if (!result) throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_CODE_INVALID);

    const { link, previous, store_id, store_name } = result;
    for (const old of previous) {
      if (old.user_id !== null && old.user_id !== user_id) {
        await this.mail(old.user_id, 'Tu WhatsApp se desconectó de Vendix', CLOSED_EMAIL.replaced);
      }
    }
    const [notices, chat] = store_id
      ? await Promise.all([this.stores.isOn(store_id), this.access.canAsk(user_id, store_id)])
      : [true, false];
    const next = [
      ...(chat ? ['Escribe MENÚ para preguntarle a Vex por tu tienda.'] : []),
      ...(notices || !chat ? ['Elige tus avisos en Vendix, en Mis notificaciones.'] : []),
    ].join(' ');
    const first_name = await this.mail(
      user_id,
      'Conectaste un celular a Vendix',
      `El celular terminado en ${ending(link.phone)} recibirá tus avisos de Vendix. Si no fuiste tú, desconéctalo en Mis notificaciones y cambia tu contraseña.`,
    );
    await this.sender.reply({
      reference: `linked:${link.id}`,
      kind: 'linked',
      to: link.phone,
      body: `Listo${first_name ? `, ${first_name}` : ''}. Quedaste conectado a ${store_name}. ${next} Escribe BAJA para no recibir más.`,
      link_id: link.id,
      user_id,
      store_id,
    });
    return this.view(user_id);
  }

  async cancelPending(user_id: number): Promise<void> {
    await this.prisma.platform_whatsapp_link_codes.updateMany({
      where: { user_id, status: { in: ['issued', 'received'] } },
      data: { status: 'cancelled' },
    });
  }

  async unlinkSelf(user_id: number): Promise<void> {
    await this.cancelPending(user_id);
    const link = await this.activeLink(user_id);
    if (link) await this.close(link, 'self', user_id);
  }

  async setQuietHours(user_id: number, quiet: QuietHours): Promise<void> {
    if (quiet.enabled && quiet.start === quiet.end) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_QUIET_INVALID);
    }
    const { count } = await this.prisma.platform_whatsapp_links.updateMany({
      where: { user_id, status: 'active' },
      data: { quiet_enabled: quiet.enabled, quiet_start: quiet.start, quiet_end: quiet.end },
    });
    if (count === 0) throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_LINKED);
  }

  async setReceiving(user_id: number, receiving: boolean): Promise<void> {
    const link = await this.activeLink(user_id);
    if (!link) throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_LINKED);
    await this.changeReceiving(link, receiving, 'vendix');
  }

  // ── Administrador de la tienda ────────────────────────────────────────────

  /** Personal activo de ESTA tienda con el celular conectado. */
  async listStaff(store_id: number) {
    const staff = await this.recipients.classify(
      store_id,
      await this.recipients.staffUserIds(store_id),
    );
    const ids = [...staff.values()].filter((p) => p.kind === 'staff').map((p) => p.user_id);
    const links = await this.prisma.platform_whatsapp_links.findMany({
      where: { user_id: { in: ids }, status: 'active' },
      include: { user: { select: { first_name: true, last_name: true } } },
      orderBy: { id: 'asc' },
    });
    return links.map((link) => ({
      user_id: link.user_id,
      name: `${link.user?.first_name ?? ''} ${link.user?.last_name ?? ''}`.trim(),
      phone_ending: ending(link.phone),
      connected_at: link.created_at,
      opted_out: link.opted_out_at !== null,
    }));
  }

  async unlinkByAdmin(store_id: number, target_user_id: number, admin_id: number): Promise<void> {
    await this.assertStaff(store_id, target_user_id);
    await this.cancelPending(target_user_id);
    const link = await this.activeLink(target_user_id);
    if (!link) throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_LINKED);
    await this.close(link, 'admin', admin_id);
  }

  // ── Desde el chat ─────────────────────────────────────────────────────────

  /**
   * Paso 2: el celular envió un código. Aún no conecta nada: guarda quién lo
   * envió para que la persona lo confirme en Vendix.
   */
  async receiveCode(code_hash: string, from: WhatsappSender, now = new Date()) {
    if (!from.phone) return null;
    await this.prisma.platform_whatsapp_link_codes.updateMany({
      where: { code_hash, status: 'issued', expires_at: { gt: now }, user_id: { not: null } },
      data: {
        status: 'received',
        received_phone: from.phone,
        received_meta_user_id: from.meta_user_id,
        received_at: now,
      },
    });
    // Releído y no por el conteo: un reintento del mismo mensaje sigue valiendo.
    const code = await this.prisma.platform_whatsapp_link_codes.findFirst({
      where: { code_hash, status: 'received', received_phone: from.phone, expires_at: { gt: now } },
      include: {
        user: { select: { first_name: true } },
        store: { select: { name: true } },
      },
    });
    return code
      ? { user_id: code.user_id, store_id: code.store_id, name: partialName(code.user?.first_name), store_name: code.store?.name ?? 'Vendix' }
      : null;
  }

  /** El celular pide no conectarse a la cuenta que lo espera. */
  async cancelByPhone(from: WhatsappSender): Promise<boolean> {
    if (!from.phone) return false;
    const { count } = await this.prisma.platform_whatsapp_link_codes.updateMany({
      where: { received_phone: from.phone, status: 'received' },
      data: { status: 'cancelled' },
    });
    return count > 0;
  }

  /** Conexión activa de quien escribe. Renueva su último uso. */
  async findBySender(from: WhatsappSender, now = new Date()): Promise<platform_whatsapp_links | null> {
    const identities = [
      ...(from.meta_user_id ? [{ meta_user_id: from.meta_user_id }] : []),
      ...(from.phone ? [{ phone: from.phone }] : []),
    ];
    if (identities.length === 0) return null;
    const link = await this.prisma.platform_whatsapp_links.findFirst({
      where: { status: 'active', user_id: { not: null }, OR: identities },
      orderBy: { id: 'desc' },
    });
    if (!link) return null;
    if (from.meta_user_id && link.meta_user_id && link.meta_user_id !== from.meta_user_id) {
      // Mismo número, otra persona para Meta: el número cambió de dueño.
      await this.close(link, 'stale', null);
      return null;
    }
    await this.prisma.platform_whatsapp_links.updateMany({
      where: { id: link.id, status: 'active' },
      data: {
        last_used_at: now,
        ...(from.meta_user_id && !link.meta_user_id ? { meta_user_id: from.meta_user_id } : {}),
      },
    });
    return link;
  }

  /** BAJA y ALTA, con su prueba (S14). */
  async changeReceiving(
    link: platform_whatsapp_links,
    receiving: boolean,
    medium: 'vendix' | 'whatsapp',
  ): Promise<void> {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const { count } = await tx.platform_whatsapp_links.updateMany({
        where: {
          id: link.id,
          status: 'active',
          opted_out_at: receiving ? { not: null } : null,
        },
        data: { opted_out_at: receiving ? null : new Date() },
      });
      if (count === 0) return;
      await tx.platform_whatsapp_consents.create({
        data: {
          user_id: link.user_id,
          link_id: link.id,
          action: receiving ? 'restored' : 'revoked',
          medium,
          phone: link.phone,
          text_version: receiving ? CONSENT_VERSION : null,
          text: receiving ? CONSENT_TEXT : null,
        },
      });
    });
  }

  async close(
    link: platform_whatsapp_links,
    reason: LinkClosedReason,
    closed_by: number | null,
  ): Promise<boolean> {
    const closed: boolean = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const { count } = await tx.platform_whatsapp_links.updateMany({
        where: { id: link.id, status: 'active' },
        data: { status: 'closed', closed_reason: reason, closed_at: new Date(), closed_by },
      });
      if (count === 0) return false;
      await tx.platform_whatsapp_consents.create({
        data: {
          user_id: link.user_id,
          link_id: link.id,
          action: 'revoked',
          medium: reason === 'chat' || reason === 'not_me' ? 'whatsapp' : 'vendix',
          phone: link.phone,
        },
      });
      return true;
    });
    if (closed && link.user_id !== null) {
      await this.mail(link.user_id, 'Tu WhatsApp se desconectó de Vendix', CLOSED_EMAIL[reason]);
    }
    return closed;
  }

  // ── Al enviar ─────────────────────────────────────────────────────────────

  /**
   * Conexión que puede recibir un aviso ahora. Una sin uso por mucho tiempo se
   * cierra: el número pudo pasar a otra persona.
   */
  async receivingLink(user_id: number, now = new Date()): Promise<platform_whatsapp_links | null> {
    const link = await this.activeLink(user_id);
    if (!link || link.opted_out_at) return null;
    if (now.getTime() - link.last_used_at.getTime() > LINK_STALE_DAYS * 86_400_000) {
      await this.close(link, 'stale', null);
      return null;
    }
    return link;
  }

  activeLink(user_id: number): Promise<platform_whatsapp_links | null> {
    return this.prisma.platform_whatsapp_links.findFirst({ where: { user_id, status: 'active' } });
  }

  /** Abrir Mis notificaciones con sesión cuenta como uso. */
  async touch(user_id: number, now = new Date()): Promise<void> {
    await this.prisma.platform_whatsapp_links.updateMany({
      where: { user_id, status: 'active' },
      data: { last_used_at: now },
    });
  }

  /** El último código que aún sirve: generar otro cancela el anterior. */
  private openCode(user_id: number) {
    return this.prisma.platform_whatsapp_link_codes.findFirst({
      where: { user_id, status: { in: ['issued', 'received'] }, expires_at: { gt: new Date() } },
      orderBy: { id: 'desc' },
    });
  }

  private async assertStaff(store_id: number, user_id: number): Promise<void> {
    const person = (await this.recipients.classify(store_id, [user_id])).get(user_id);
    if (person?.kind !== 'staff') {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_STAFF);
    }
  }

  private async assertPassword(user_id: number, password: string): Promise<void> {
    const key = `vendix-whatsapp:password:${user_id}`;
    // Se cuenta antes de comparar: intentos en paralelo no pasan del límite.
    await this.redis.set(key, 0, 'EX', PASSWORD_WINDOW_SECONDS, 'NX');
    const attempts = await this.redis.incr(key);
    if (attempts > PASSWORD_ATTEMPTS) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_TOO_MANY_ATTEMPTS);
    }
    const user = await this.prisma.users.findUnique({
      where: { id: user_id },
      select: { password: true },
    });
    if (!user?.password || !(await bcrypt.compare(password, user.password))) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_PASSWORD_INVALID);
    }
    await this.redis.del(key);
  }

  /** Correo de seguridad. Nunca lanza; devuelve el nombre de la persona. */
  private async mail(user_id: number, title: string, body: string): Promise<string | null> {
    try {
      const user = await this.prisma.users.findUnique({
        where: { id: user_id },
        select: { email: true, first_name: true },
      });
      if (!user?.email) return user?.first_name ?? null;
      const message = buildNotificationEmail({
        firstName: user.first_name,
        storeName: null,
        title,
        body,
        actionUrl: null,
      });
      await this.email.sendEmail(user.email, message.subject, message.html, message.text);
      return user.first_name ?? null;
    } catch (error) {
      this.logger.error(`Link e-mail to user ${user_id} failed: ${(error as Error).message}`);
      return null;
    }
  }
}

function ending(phone: string | null): string {
  return (phone ?? '').slice(-4);
}

/** «Laura» → «L***»: el chat no revela de quién es la cuenta. */
function partialName(name: string | null | undefined): string {
  const first = name?.trim()[0];
  return first ? `${first}***` : 'una persona';
}
