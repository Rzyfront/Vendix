import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { MyNotificationsService } from '../my-notifications.service';
import { NotificationRecipientsService } from '../notification-recipients.service';
import { VendixWhatsappEligibilityService } from './vendix-whatsapp-eligibility.service';
import { VENDIX_WHATSAPP_NOTICES, VendixWhatsappNotice } from './vendix-whatsapp-notices';

/** Qué avisos quiere cada persona por WhatsApp en cada tienda. */
@Injectable()
export class VendixWhatsappPreferencesService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly recipients: NotificationRecipientsService,
    private readonly my_notifications: MyNotificationsService,
    private readonly eligibility: VendixWhatsappEligibilityService,
  ) {}

  async assertStaff(store_id: number, user_id: number): Promise<void> {
    const person = (await this.recipients.classify(store_id, [user_id])).get(user_id);
    if (person?.kind !== 'staff') throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_STAFF);
  }

  /** Solo los que la tienda envía a esta persona y su permiso le deja ver. */
  async list(store_id: number, user_id: number) {
    const [notices, rows] = await Promise.all([
      this.offered(store_id, user_id),
      this.prisma.platform_whatsapp_preferences.findMany({ where: { store_id, user_id } }),
    ]);
    const saved = new Map(rows.map((row) => [row.notice, row]));
    return notices.map((notice) => ({
      key: notice.key,
      label: notice.label,
      description: notice.description,
      enabled: saved.get(notice.key)?.enabled ?? false,
      always: saved.get(notice.key)?.always ?? false,
    }));
  }

  async update(
    store_id: number,
    user_id: number,
    key: string,
    change: { enabled?: boolean; always?: boolean },
  ) {
    const notice = (await this.offered(store_id, user_id)).find((item) => item.key === key);
    if (!notice) throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOTICE_INVALID);
    const data = {
      ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
      ...(change.always !== undefined ? { always: change.always } : {}),
    };
    await this.prisma.platform_whatsapp_preferences.upsert({
      where: { store_id_user_id_notice: { store_id, user_id, notice: notice.key } },
      create: { store_id, user_id, notice: notice.key, ...data },
      update: data,
    });
    return this.list(store_id, user_id);
  }

  private async offered(store_id: number, user_id: number): Promise<VendixWhatsappNotice[]> {
    const permissions = await this.eligibility.permissions(store_id, user_id);
    const offered: VendixWhatsappNotice[] = [];
    for (const notice of VENDIX_WHATSAPP_NOTICES) {
      if (!permissions.has(notice.permission)) continue;
      for (const flow_key of notice.flow_keys) {
        if (await this.my_notifications.receivesFlow(store_id, user_id, flow_key)) {
          offered.push(notice);
          break;
        }
      }
    }
    return offered;
  }
}
