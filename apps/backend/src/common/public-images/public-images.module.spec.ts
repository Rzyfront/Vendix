import { getQueueToken } from '@nestjs/bullmq';
import { Controller, Global, Module, UseInterceptors } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { WishlistModule } from '../../domains/ecommerce/wishlist/wishlist.module';
import { WishlistService } from '../../domains/ecommerce/wishlist/wishlist.service';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { S3PathHelper } from '../helpers/s3-path.helper';
import { S3Service } from '../services/s3.service';
import { ImageSizesInterceptor } from './image-sizes.interceptor';
import { PUBLIC_IMAGE_QUEUE } from './public-images.jobs';
import { PublicImagesModule } from './public-images.module';

@UseInterceptors(ImageSizesInterceptor)
@Controller('prueba')
class StorefrontController {}

/** En la app lo aporta `HelpersModule`, que es global. */
@Global()
@Module({ providers: [S3PathHelper], exports: [S3PathHelper] })
class AppGlobalsModule {}

/** Como un módulo de la tienda que no importa nada de imágenes. */
@Module({ controllers: [StorefrontController] })
class StorefrontModule {}

describe('PublicImagesModule', () => {

  it('arranca con los módulos de la tienda', async () => {
    const add = jest.fn(async () => undefined);
    const prisma = { public_image_sizes: { findMany: jest.fn(async () => []) } };
    const env = { PUBLIC_IMAGES_BASE_URL: 'https://img.example.com', PUBLIC_IMAGES_STORES: '94' };
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => env] }),
        EventEmitterModule.forRoot(),
        ScheduleModule.forRoot({ cronJobs: false }),
        AppGlobalsModule,
        PublicImagesModule,
        StorefrontModule,
        WishlistModule,
      ],
    })
      .overrideProvider(getQueueToken(PUBLIC_IMAGE_QUEUE)).useValue({ add, close: async () => undefined })
      .overrideProvider(GlobalPrismaService).useValue(prisma)
      .compile();

    expect(module.select(StorefrontModule).get(StorefrontController)).toBeDefined();
    expect(module.get(WishlistService, { strict: false })).toBeDefined();
    expect(module.get(EventEmitter2, { strict: false })).toBe(
      (module.get(S3Service, { strict: false }) as unknown as { events: EventEmitter2 }).events,
    );
  });
});
