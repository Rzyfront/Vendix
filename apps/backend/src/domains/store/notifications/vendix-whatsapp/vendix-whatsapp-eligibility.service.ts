import { Injectable } from '@nestjs/common';
import { platform_whatsapp_links } from '@prisma/client';
import { resolveUserStorePermissions } from '../../../../common/utils/user-store-permissions.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixWhatsappLinksService } from '../../../../vendix-whatsapp/links/vendix-whatsapp-links.service';
import { MyNotificationsService } from '../my-notifications.service';
import { NotificationRecipientsService } from '../notification-recipients.service';
import { VendixWhatsappNotice } from './vendix-whatsapp-notices';

export type EligibilityResult =
  | { ok: false; reason: string }
  | { ok: true; link: platform_whatsapp_links; always: boolean; permissions: Set<string> };

/**
 * Regla única de quién recibe un aviso (S8): persona activa de esa tienda, con
 * el permiso para ver el dato, el aviso encendido por la tienda y por ella, y
 * su celular conectado. Se aplica al encolar y otra vez al enviar.
 */
@Injectable()
export class VendixWhatsappEligibilityService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly recipients: NotificationRecipientsService,
    private readonly my_notifications: MyNotificationsService,
    private readonly links: VendixWhatsappLinksService,
  ) {}

  async check(
    store_id: number,
    user_id: number,
    notice: VendixWhatsappNotice,
    flow_key: string,
  ): Promise<EligibilityResult> {
    const preference = await this.prisma.platform_whatsapp_preferences.findUnique({
      where: { store_id_user_id_notice: { store_id, user_id, notice: notice.key } },
    });
    if (!preference?.enabled) return no('La persona no pidió este aviso');
    const person = (await this.recipients.classify(store_id, [user_id])).get(user_id);
    if (person?.kind !== 'staff') return no('La persona ya no es personal activo de la tienda');
    if (!(await this.my_notifications.receivesFlow(store_id, user_id, flow_key))) {
      return no('La tienda apagó este aviso o lo envía a otras personas');
    }
    const permissions = await this.permissions(store_id, user_id);
    if (!permissions.has(notice.permission)) return no('La persona no tiene permiso para ver este dato');
    const link = await this.links.receivingLink(user_id);
    if (!link) return no('Sin celular conectado o dado de baja');
    return { ok: true, link, always: preference.always, permissions };
  }

  async permissions(store_id: number, user_id: number): Promise<Set<string>> {
    return new Set(await resolveUserStorePermissions(this.prisma as never, user_id, store_id));
  }
}

function no(reason: string): EligibilityResult {
  return { ok: false, reason };
}
