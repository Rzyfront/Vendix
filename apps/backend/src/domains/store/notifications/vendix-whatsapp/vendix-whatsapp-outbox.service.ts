import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { notification_type_enum, Prisma } from '@prisma/client';
import { localDateString, resolveTimezoneCascade } from '../../../../common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixWhatsappStoresService } from '../../../../vendix-whatsapp/stores/vendix-whatsapp-stores.service';
import { VendixWhatsappEligibilityService } from './vendix-whatsapp-eligibility.service';
import { noticeFactKey, noticeOfFlow } from './vendix-whatsapp-notices';

export interface VendixWhatsappOutboxInput {
  store_id: number;
  type: notification_type_enum | string;
  flow_key: string | null;
  data?: Record<string, unknown> | null;
  /** Personas que ya recibieron el aviso; sin la lista, toda la tienda. */
  user_ids?: number[];
}

export interface VendixWhatsappDeliveryPayload {
  flow_key: string;
  data: Record<string, unknown>;
}

/**
 * Pone un aviso en la misma bandeja de salida del correo
 * (`notification_deliveries`), con su propio canal. Lo envía
 * `VendixWhatsappDeliveriesJob`. Nunca lanza ni retrasa la campana ni el correo.
 */
@Injectable()
export class VendixWhatsappOutboxService {
  private readonly logger = new Logger(VendixWhatsappOutboxService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly stores: VendixWhatsappStoresService,
    private readonly eligibility: VendixWhatsappEligibilityService,
  ) {}

  async enqueue(input: VendixWhatsappOutboxInput): Promise<number> {
    const { store_id, flow_key } = input;
    const notice = noticeOfFlow(flow_key);
    if (!notice || !flow_key || input.user_ids?.length === 0) return 0;
    try {
      if (!(await this.stores.isOn(store_id))) return 0;
      // Solo quien lo pidió y tiene un celular: casi siempre pocas personas.
      const wanted = await this.prisma.platform_whatsapp_preferences.findMany({
        where: {
          store_id,
          notice: notice.key,
          enabled: true,
          ...(input.user_ids ? { user_id: { in: input.user_ids } } : {}),
          user: { platform_whatsapp_links: { some: { status: 'active', opted_out_at: null } } },
        },
        select: { user_id: true },
      });
      const user_ids: number[] = [];
      for (const { user_id } of wanted) {
        const result = await this.eligibility.check(store_id, user_id, notice, flow_key);
        if (result.ok) user_ids.push(user_id);
      }
      if (user_ids.length === 0) return 0;

      const store = await this.prisma.stores.findUnique({
        where: { id: store_id },
        select: { timezone: true },
      });
      const data = input.data ?? {};
      const day = localDateString(new Date(), resolveTimezoneCascade(store?.timezone));
      const fact = noticeFactKey(notice.key, data, day) ?? `notice:${randomUUID()}`;
      const payload: VendixWhatsappDeliveryPayload = { flow_key, data };
      const { count } = await this.prisma.notification_deliveries.createMany({
        data: user_ids.map((user_id) => ({
          store_id,
          user_id,
          channel: 'vendix_whatsapp' as const,
          type: String(input.type) as notification_type_enum,
          dedupe_key: fact.slice(0, 191),
          payload: payload as unknown as Prisma.InputJsonValue,
        })),
        skipDuplicates: true,
      });
      return count;
    } catch (error) {
      this.logger.error(
        `[${flow_key}] WhatsApp notice not queued for store ${store_id}: ${(error as Error)?.message}`,
      );
      return 0;
    }
  }
}
