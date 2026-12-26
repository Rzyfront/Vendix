import { Controller, Get, Header, Logger, Param, Redirect } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../../common/decorators/public.decorator';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { SETTINGS_BUTTON_PATH } from '../../../vendix-whatsapp/templates/vendix-whatsapp-templates';
import { NoticeLinksService } from '../../store/notifications/external/notice-links.service';
import { userAddress } from '../../store/notifications/external/notice-targets.service';
import { storeAdminUrl } from '../../store/notifications/store-admin-url.util';

/**
 * Botones de los mensajes: una referencia opaca que vence lleva a la pantalla
 * de la tienda, y esa pantalla exige sesión (S12). Aquí no se muestra ningún
 * dato; una referencia que no sirve lleva al inicio.
 */
@Controller('public/vendix-whatsapp/r')
export class VendixWhatsappLinkController {
  private readonly logger = new Logger(VendixWhatsappLinkController.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: ConfigService,
    private readonly notice_links: NoticeLinksService,
  ) {}

  @Public()
  @Get(':token')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Redirect()
  async detail(@Param('token') token: string) {
    await this.countAsUse(token);
    return this.resolve(token);
  }

  @Public()
  @Get(':token/avisos')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Redirect()
  async settings(@Param('token') token: string) {
    await this.countAsUse(token);
    const stop = await this.stopUrl(token);
    if (stop) return { url: stop, statusCode: 302 };
    return this.resolve(token, SETTINGS_BUTTON_PATH);
  }

  /**
   * Un aviso que la tienda mandó a una persona elegida (el cierre de caja) se
   * deja de recibir en la página de QUI-1379: ahí un botón hace el cambio.
   */
  private async stopUrl(token: string): Promise<string | null> {
    const message = await this.message(token);
    const flow_key = /^notice(?:_test)?:(.+)$/.exec(message?.kind ?? '')?.[1];
    if (!message?.store_id || !message.user_id || !flow_key) return null;
    const recipient = await this.prisma.notice_recipients.findUnique({
      where: {
        store_id_flow_key_channel_address: {
          store_id: message.store_id,
          flow_key,
          channel: 'whatsapp',
          address: userAddress(message.user_id),
        },
      },
      select: { id: true },
    });
    return recipient
      ? this.notice_links.url({ kind: 'stop', store_id: message.store_id, id: recipient.id })
      : null;
  }

  private async message(token: string) {
    return /^[\w-]{32}$/.test(token)
      ? this.prisma.platform_whatsapp_messages.findFirst({
          where: { link_token: token, link_expires_at: { gt: new Date() } },
          select: { store_id: true, user_id: true, kind: true, link_path: true, link_id: true },
        })
      : null;
  }

  /** Tocar un botón cuenta como uso: quien solo lee sus avisos sigue conectado. */
  private async countAsUse(token: string): Promise<void> {
    try {
      const message = await this.message(token);
      if (!message?.link_id) return;
      await this.prisma.platform_whatsapp_links.updateMany({
        where: { id: message.link_id, status: 'active' },
        data: { last_used_at: new Date() },
      });
    } catch (error) {
      // El botón abre su pantalla aunque no se pueda anotar el uso.
      this.logger.warn(`Link use not recorded: ${(error as Error)?.message}`);
    }
  }

  private async resolve(token: string, path?: string): Promise<{ url: string; statusCode: number }> {
    const home = this.config.get<string>('FRONTEND_URL')?.trim() || 'https://vendix.com';
    const message = await this.message(token);
    const url = message?.store_id
      ? await storeAdminUrl(this.prisma, message.store_id, path ?? message.link_path)
      : null;
    return { url: url ?? home, statusCode: 302 };
  }
}
