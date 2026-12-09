import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { S3Module } from '@common/services/s3.module';
import { AppMediaService } from './app-media.service';

/**
 * Leaf module of the store gallery (`store_app_media`). Apps owns its screens;
 * QUI-1200 (D3) shares the same gallery with the print formats, so the service
 * is published from here instead of being registered twice.
 */
@Module({
  imports: [PrismaModule, S3Module],
  providers: [AppMediaService],
  exports: [AppMediaService],
})
export class AppMediaModule {}
