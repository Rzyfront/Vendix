import { Controller, Get, Header, HttpCode, HttpStatus, Query } from '@nestjs/common';
import { Public } from '../../../../../common/decorators/public.decorator';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { CrmUnsubscribeService } from './crm-unsubscribe.service';

/** 1x1 transparent GIF. */
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/**
 * Open pixel of campaign emails rendered from a template (QUI-1131). The
 * token (HMAC of message + store) is the only input: a valid one stamps
 * `read_at` once and moves a sent/delivered message to `read`; anything else
 * writes nothing. It always answers the GIF, so the email never shows a broken
 * image. Opens are approximate (clients that block images never call it).
 */
@Controller('public/crm/open')
export class CrmOpenTrackingController {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly tokens: CrmUnsubscribeService,
  ) {}

  @Public()
  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Content-Type', 'image/gif')
  @Header('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
  @Header('Pragma', 'no-cache')
  async open(@Query('t') token?: string): Promise<Buffer> {
    const payload = this.tokens.verifyOpenToken(token);
    if (payload) {
      try {
        const stamped = await this.prisma.crm_messages.updateMany({
          where: {
            id: payload.message_id,
            store_id: payload.store_id,
            channel: 'email',
            direction: 'outbound',
            campaign_id: { not: null },
            read_at: null,
          },
          data: { read_at: new Date() },
        });
        if (stamped.count > 0) {
          await this.prisma.crm_messages.updateMany({
            where: {
              id: payload.message_id,
              store_id: payload.store_id,
              status: { in: ['sent', 'delivered'] },
            },
            data: { status: 'read' },
          });
        }
      } catch {
        // Tracking must never break the image.
      }
    }
    return PIXEL;
  }
}
