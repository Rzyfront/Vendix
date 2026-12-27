import { BullModule } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { PrismaModule } from '../../prisma/prisma.module';
import { S3Module } from '../services/s3.module';
import { ImageSizesIndexInterceptor, ImageSizesInterceptor } from './image-sizes.interceptor';
import {
  PUBLIC_IMAGE_QUEUE,
  PublicImagesListener,
  PublicImagesNightlyJob,
  PublicImagesProcessor,
} from './public-images.jobs';
import { PublicImagesService } from './public-images.service';
import { UnsavedImagesService } from './unsaved-images.service';

/** Global: los controladores de la tienda usan `ImageSizesInterceptor`. */
@Global()
@Module({
  imports: [PrismaModule, S3Module, BullModule.registerQueue({ name: PUBLIC_IMAGE_QUEUE })],
  providers: [
    PublicImagesService,
    ImageSizesInterceptor,
    { provide: APP_INTERCEPTOR, useClass: ImageSizesIndexInterceptor },
    PublicImagesListener,
    PublicImagesProcessor,
    PublicImagesNightlyJob,
    UnsavedImagesService,
  ],
  exports: [PublicImagesService, ImageSizesInterceptor],
})
export class PublicImagesModule {}
