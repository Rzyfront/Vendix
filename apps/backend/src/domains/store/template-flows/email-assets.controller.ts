import { Controller, Get, Logger, NotFoundException, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../../../common/decorators/public.decorator';
import { S3Service } from '@common/services/s3.service';
import { EmailAssetUrlService } from './email-asset-url.service';

// sharp 0.35 types are ESM-only (export default) but the CJS runtime exports the function.
const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports

/**
 * QUI-1131 · Public image endpoint of sent emails (see EmailAssetUrlService).
 * Redirects to a 1-hour presigned URL; email clients (and the Gmail image
 * proxy) follow it.
 *
 * Store logos and product images are uploaded as WebP, which Outlook for
 * desktop does not display. A `.webp` key is served from a PNG copy
 * (`<key>.email.png`, same folder), created once on first request.
 */
@Controller('public/email-assets')
export class EmailAssetsController {
  private readonly logger = new Logger(EmailAssetsController.name);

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
    const servedKey = await this.emailSafeKey(key);
    const url = await this.s3.signUrl(servedKey, false, 60 * 60).catch(() => undefined);
    if (!url) throw new NotFoundException();
    res.setHeader('Cache-Control', 'public, max-age=1800');
    res.redirect(302, url);
  }

  /** PNG copy of a WebP image (Outlook-safe); any other format as is. */
  async emailSafeKey(key: string): Promise<string> {
    if (!/\.webp$/i.test(key)) return key;
    const pngKey = key.replace(/\.webp$/i, '.email.png');
    try {
      if (await this.s3.objectExists(pngKey)) return pngKey;
      const source = await this.s3.downloadFile(key);
      const png = await sharp(source).png({ compressionLevel: 9 }).toBuffer();
      await this.s3.uploadFile(png, pngKey, 'image/png');
      return pngKey;
    } catch (error) {
      // Better a WebP image than none: modern clients still show it.
      this.logger.warn(`PNG copy of ${key} failed: ${(error as Error)?.message ?? error}`);
      return key;
    }
  }
}
