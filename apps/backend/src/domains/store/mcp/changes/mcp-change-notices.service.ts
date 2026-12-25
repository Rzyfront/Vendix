import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { resolveStoreTimezoneOrDefault } from '../../../../common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixWhatsappAccessService } from '../../../../vendix-whatsapp/assistant/vendix-whatsapp-access.service';
import { VendixWhatsappSenderService } from '../../../../vendix-whatsapp/sender/vendix-whatsapp-sender.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { quietUntil } from '../../notifications/vendix-whatsapp/quiet-hours.util';
import { CHOICE } from '../../vendix-whatsapp-assistant/assistant-commands';
import { isHidden, safeReply } from '../../vendix-whatsapp-assistant/safe-reply';
import { MCP_CHANGES_PATH } from '../mcp.constants';

/** Meta solo deja escribir libremente a quien escribió en las últimas 24 horas. */
const CHAT_WINDOW_MS = 24 * 3_600_000;
/** Con botones, Meta no acepta más. */
const MAX_WHATSAPP_BODY = 1024;

export interface PendingChangeNotice {
  id: number;
  user_id: number;
  store_id: number;
  store_name: string;
  connection_name: string;
  summary: string;
}

/**
 * Avisa a la persona que hay un cambio por aprobar. Nunca lanza: sin aviso, el
 * cambio igual queda en la lista de Vendix.
 */
@Injectable()
export class McpChangeNoticesService {
  private readonly logger = new Logger(McpChangeNoticesService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly notifications: NotificationsService,
    private readonly access: VendixWhatsappAccessService,
    private readonly sender: VendixWhatsappSenderService,
  ) {}

  async pending(change: PendingChangeNotice, now = new Date()): Promise<void> {
    await Promise.all([
      this.quietly('bell', () => this.bell(change)),
      this.quietly('whatsapp', () => this.whatsapp(change, now)),
    ]);
  }

  /** Aprobar por WhatsApp está permitido a esta persona en esta tienda. */
  async canUseWhatsapp(user_id: number, store_id: number): Promise<boolean> {
    return (
      (await this.access.canAsk(user_id, store_id)) &&
      (await this.access.approvalsOn(store_id))
    );
  }

  private async bell(change: PendingChangeNotice): Promise<void> {
    await this.notifications.sendToUser(
      change.store_id,
      change.user_id,
      'mcp_change_approval',
      'Un cambio espera tu aprobación',
      `Lo propuso la conexión «${change.connection_name}». Tienes 30 minutos.`,
      { route: `${MCP_CHANGES_PATH}/${change.id}`, change_id: change.id },
    );
  }

  private async whatsapp(change: PendingChangeNotice, now: Date): Promise<void> {
    const { user_id, store_id } = change;
    const body = [
      `*${change.store_name}*`,
      `La conexión «${change.connection_name}» propone:`,
      change.summary,
      '¿Lo aprobamos? Tienes 30 minutos.',
    ].join('\n');
    // Aprobar algo que no se ve completo no es aprobarlo.
    if (body.length > MAX_WHATSAPP_BODY || isHidden(safeReply(body))) return;
    const link = await this.prisma.platform_whatsapp_links.findFirst({
      where: { user_id, status: 'active', opted_out_at: null },
      orderBy: { id: 'desc' },
    });
    if (!link || !(await this.canUseWhatsapp(user_id, store_id))) return;
    const timezone = await resolveStoreTimezoneOrDefault(this.prisma, store_id);
    if (quietUntil(link, timezone, now)) return;
    const recent = await this.prisma.platform_whatsapp_messages.count({
      where: {
        direction: 'inbound',
        sender_key: {
          in: [link.phone, link.meta_user_id].flatMap((from) =>
            from ? [createHash('sha256').update(from).digest('hex')] : [],
          ),
        },
        created_at: { gt: new Date(now.getTime() - CHAT_WINDOW_MS) },
      },
    });
    if (recent === 0) return;
    await this.sender.reply({
      reference: `mcp-change:${change.id}`,
      kind: 'approval:mcp',
      to: link.phone,
      body,
      interactive: {
        type: 'buttons',
        buttons: [
          { id: CHOICE.approveMcp(change.id), title: 'Aprobar' },
          { id: CHOICE.discardMcp(change.id), title: 'Cancelar' },
        ],
      },
      link_id: link.id,
      user_id,
      store_id,
    });
  }

  private async quietly(channel: string, send: () => Promise<void>) {
    try {
      await send();
    } catch (error) {
      this.logger.error(`MCP change ${channel} notice failed: ${(error as Error)?.name}`);
    }
  }
}
