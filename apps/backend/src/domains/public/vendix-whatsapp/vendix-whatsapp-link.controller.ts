import { Controller, Get, Header, Param, Redirect } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../../common/decorators/public.decorator';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { SETTINGS_BUTTON_PATH } from '../../../vendix-whatsapp/templates/vendix-whatsapp-templates';
import { storeAdminUrl } from '../../store/notifications/store-admin-url.util';

/**
 * Botones de los mensajes: una referencia opaca que vence lleva a la pantalla
 * de la tienda, y esa pantalla exige sesión (S12). Aquí no se muestra ningún
 * dato; una referencia que no sirve lleva al inicio.
 */
@Controller('public/vendix-whatsapp/r')
export class VendixWhatsappLinkController {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: ConfigService,
  ) {}

  @Public()
  @Get(':token')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Redirect()
  detail(@Param('token') token: string) {
    return this.resolve(token);
  }

  @Public()
  @Get(':token/avisos')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Redirect()
  settings(@Param('token') token: string) {
    return this.resolve(token, SETTINGS_BUTTON_PATH);
  }

  private async resolve(token: string, path?: string): Promise<{ url: string; statusCode: number }> {
    const home = this.config.get<string>('FRONTEND_URL')?.trim() || 'https://vendix.com';
    const message = /^[\w-]{32}$/.test(token)
      ? await this.prisma.platform_whatsapp_messages.findFirst({
          where: { link_token: token, link_expires_at: { gt: new Date() } },
          select: { store_id: true, link_path: true },
        })
      : null;
    const url = message?.store_id
      ? await storeAdminUrl(this.prisma, message.store_id, path ?? message.link_path)
      : null;
    return { url: url ?? home, statusCode: 302 };
  }
}
