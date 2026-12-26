import { Injectable, Optional } from '@nestjs/common';
import type { notice_recipients } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { normalizeE164 } from '../../../../messaging/utils/sms.util';
import {
  VENDIX_NOTICE_BLOCKED,
  VendixWhatsappNoticeChannel,
  type VendixNoticeDestination,
} from './vendix-whatsapp-notice.channel';
import { NotificationRecipientsService } from '../notification-recipients.service';

export type NoticeRecipientRow = Pick<notice_recipients, 'id' | 'channel' | 'address' | 'user_id'>;

export interface NoticeTarget {
  /** Correo o teléfono al que sale; '' si no hay a dónde enviar. */
  address: string;
  /** Por qué no recibe; `null` = puede recibir. */
  blocked: string | null;
  /** Sale por el WhatsApp de Vendix al celular que la persona conectó. */
  vendix?: VendixNoticeDestination;
  /** Horario sin mensajes de la persona: el envío automático espera. */
  wait_until?: Date | null;
}

export const NOTICE_BLOCKED = {
  staff: 'Ya no es parte del personal activo de la tienda.',
  no_email: 'No tiene correo.',
  admins_only: 'A ciegas, los cierres solo les llegan a los administradores.',
} as const;

/** A qué dirección sale cada destinatario y si puede recibir. */
@Injectable()
export class NoticeTargetsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly staff: NotificationRecipientsService,
    @Optional() private readonly vendix?: VendixWhatsappNoticeChannel,
  ) {}

  async resolve(
    store_id: number,
    recipients: readonly NoticeRecipientRow[],
    admins_only: boolean,
    /** Permiso que pide el aviso para salir por el WhatsApp de Vendix. */
    vendix_permission?: string,
  ): Promise<Map<number, NoticeTarget>> {
    const user_ids = recipients.flatMap((r) => (r.user_id ? [r.user_id] : []));
    const [people, hidden] = await Promise.all([
      this.staff.classify(store_id, user_ids),
      admins_only ? this.nonAdmins(store_id) : null,
    ]);
    const targets = new Map<number, NoticeTarget>();
    for (const recipient of recipients) {
      if (isUserAddress(recipient.address)) {
        const person = recipient.user_id ? people.get(recipient.user_id) : undefined;
        if (recipient.channel === 'whatsapp') {
          targets.set(
            recipient.id,
            !person
              ? { address: '', blocked: NOTICE_BLOCKED.staff }
              : hidden?.user_ids.has(person.user_id)
                ? { address: '', blocked: NOTICE_BLOCKED.admins_only }
                : ((await this.vendix?.target(store_id, person.user_id, vendix_permission)) ?? {
                    address: '',
                    blocked: VENDIX_NOTICE_BLOCKED.off,
                  }),
          );
          continue;
        }
        const address = person?.email?.toLowerCase() ?? '';
        targets.set(recipient.id, {
          address,
          blocked: !person
            ? NOTICE_BLOCKED.staff
            : !address
              ? NOTICE_BLOCKED.no_email
              : hidden?.user_ids.has(person.user_id) || hidden?.addresses.has(address)
                ? NOTICE_BLOCKED.admins_only
                : null,
        });
        continue;
      }
      targets.set(recipient.id, {
        address: recipient.address,
        // El cajero tampoco lo recibe escribiendo su propio correo o número.
        blocked: hidden?.addresses.has(recipient.address) ? NOTICE_BLOCKED.admins_only : null,
      });
    }
    return targets;
  }

  /** Personal activo con ese correo, para no tratarlo como alguien ajeno. */
  async staffByEmail(store_id: number, email: string): Promise<number | null> {
    const links = await this.prisma.store_users.findMany({
      where: { store_id, user: { email: { equals: email, mode: 'insensitive' } } },
      select: { user_id: true },
    });
    const people = await this.staff.classify(store_id, links.map((link) => link.user_id));
    return people.keys().next().value ?? null;
  }

  async staffMember(store_id: number, user_id: number) {
    return (await this.staff.classify(store_id, [user_id])).get(user_id) ?? null;
  }

  /** Personal que no administra la tienda, con sus correos y teléfonos. */
  private async nonAdmins(store_id: number): Promise<{ user_ids: Set<number>; addresses: Set<string> }> {
    const [staff, admins] = await Promise.all([
      this.staff.staffUserIds(store_id),
      this.staff.adminUserIds(store_id),
    ]);
    const ids = staff.filter((id) => !admins.includes(id));
    const users = ids.length
      ? await this.prisma.users.findMany({
          where: { id: { in: ids } },
          select: { email: true, phone: true },
        })
      : [];
    const addresses = users.flatMap((user) => [
      user.email?.trim().toLowerCase(),
      normalizeE164(user.phone),
    ]);
    return {
      user_ids: new Set(ids),
      addresses: new Set(addresses.filter((address): address is string => !!address)),
    };
  }
}

export const userAddress = (user_id: number): string => `user:${user_id}`;
export const isUserAddress = (address: string): boolean => address.startsWith('user:');
