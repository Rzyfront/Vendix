import { Controller, Get, NotFoundException, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../../../common/decorators/public.decorator';
import { S3Service } from '@common/services/s3.service';
import { EmailAssetUrlService } from './email-asset-url.service';

/**
 * QUI-1131 · Public image endpoint of sent emails (see EmailAssetUrlService).
 * Redirects to a 1-hour presigned URL; email clients (and the Gmail image
 * proxy) follow it.
 */
@Controller('public/email-assets')
export class EmailAssetsController {
  constructor(
    private readonly urls: EmailAssetUrlService,
    private readonly s3: S3Service,
  ) {}

  @Public()
  @Get()
  async redirect(
    @Query('k') key: string,
    @Query('s') signature: string,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.urls.verify(key, signature)) throw new NotFoundException();
    const url = await this.s3.signUrl(key, false, 60 * 60).catch(() => undefined);
    if (!url) throw new NotFoundException();
    res.setHeader('Cache-Control', 'public, max-age=1800');
    res.redirect(302, url);
  }
}
